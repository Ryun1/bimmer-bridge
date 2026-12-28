//! The structure tests: the roadmap's anti-goals, tested, where the compiler cannot hold them. That
//! no test, dev tool or test helper can name libkline's port or its device open is the compiler's:
//! their modules are not given them, and build.zig proves it (refusedBuild). Held here: that
//! build.zig keeps those modules apart; that no file but src/service/device.zig imports the open, nor
//! any but src/main.zig the opener (a module is every file its root imports); that device.zig hands
//! it on once, to the one constructor that also takes the latch, the gate's identity and the holder
//! check (plan 5, task 15); who names libkline's session, whose `device` field holds the port (Zig
//! has no private fields); that a recording is opened in place of the cable only by the opener under
//! testing/; and that nothing the installed ediabasd is built from reaches the dev tools or that
//! opener.
//!
//! Each walks the real tree (src/ and the package around it), never a list of files, and fails on
//! a file it cannot read, a symbolic link, or anything that is neither a file nor a folder. The
//! words they look for are built from pieces, so that this file does not hold them itself. What a
//! scan of the source cannot see (a name built at compile time, a type taken by reflection) is
//! caught by the symbol check (src/testing/symbols.zig, and src/main.zig's own for the installed
//! executable), which reads every binary the package builds but the test binary of
//! testing/job_cases.zig. What none of them can see is said in each test's comment, and here:
//!
//! - A raw open of a device node through the OS (`std.c.open`, `std.Io.Dir.openFile` on a /dev
//!   path) in any file: the anti-goal is about libkline's openers, and an OS open is not one of
//!   them by name or by symbol. No test catches it (review of task 4, Minor 9).
//! - A function inlined into its caller leaves no symbol, and ReleaseSafe inlines (review of
//!   task 4, Minor 8). The symbol check runs on the build the tests run on (it gates install
//!   through core-tests), its canary fails a build with no symbol table, and every function it
//!   looks for is `noinline` (libkline's C names are `export`, which keep theirs): the test
//!   "every function the symbol checks look for is noinline" below. Every libkline open of a
//!   device goes through the port's own open (kline/src/port.zig, the one open of the device
//!   path), which is one of them, so a binary that links any device open holds its name. The needles
//!   for test helpers and dev tools by module name (`scripted_runner`, `link_cases`, …) name no
//!   `noinline` function: a helper inlined whole would leave none of its names.

const std = @import("std");
const symbols = @import("testing/symbols.zig");

/// A file under src/ (any kind of file: a scan of text does not care what it is), read whole.
const Source = struct {
    /// Relative to src/, with '/' between folders.
    path: []const u8,
    text: [:0]const u8,
    /// For a .zig file, the text with every `@"…"` identifier written as the name it stands for
    /// (`@"Sess\x69on"` is Session); for any other file, the text.
    decoded: []const u8,

    fn isZig(f: Source) bool {
        return isZigName(f.path);
    }

    fn under(f: Source, folder: []const u8) bool {
        return std.mem.startsWith(u8, f.path, folder) and f.path.len > folder.len and f.path[folder.len] == '/';
    }

    /// In the text as written, or with its escaped identifiers decoded.
    fn holds(f: Source, needle: []const u8) bool {
        return std.mem.indexOf(u8, f.text, needle) != null or std.mem.indexOf(u8, f.decoded, needle) != null;
    }
};

/// Whether a file on disk is one Zig can import: without regard to letter case, as on macOS
/// `x.ZIG` opens as `x.zig`.
fn isZigName(name: []const u8) bool {
    return std.ascii.endsWithIgnoreCase(name, ".zig");
}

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
        try files.append(a, .{ .path = path, .text = text, .decoded = try decodedText(a, path, text) });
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
        if (!isZigName(entry.basename)) continue;
        if (!std.mem.eql(u8, entry.path, "build.zig")) {
            std.debug.print("{s}: a .zig file outside src/ other than build.zig\n", .{entry.path});
            return error.TestUnexpectedResult;
        }
        const text = try entry.dir.readFileAllocOptions(io, entry.basename, a, .unlimited, .of(u8), 0);
        try files.append(a, .{ .path = try a.dupe(u8, entry.path), .text = text, .decoded = try decodedText(a, entry.path, text) });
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

/// An identifier's name: `@"x"` is `x`, its escapes decoded (`@"Sess\x69on"` is Session). One
/// that does not decode fails the test.
fn identName(a: std.mem.Allocator, raw: []const u8) ![]const u8 {
    if (raw.len >= 3 and raw[0] == '@' and raw[1] == '"') return literal(a, raw[1..]);
    return raw;
}

/// A .zig file's text with each `@"…"` identifier replaced by its name (comments and strings
/// as they are); any other file's text unchanged.
fn decodedText(a: std.mem.Allocator, path: []const u8, text: [:0]const u8) ![]const u8 {
    if (!isZigName(path)) return text;
    var out: std.ArrayList(u8) = .empty;
    var at: usize = 0;
    for (try tokensOf(a, text)) |tok| {
        if (tok.tag != .identifier or text[tok.loc.start] != '@') continue;
        try out.appendSlice(a, text[at..tok.loc.start]);
        try out.appendSlice(a, try identName(a, tokenText(text, tok)));
        at = tok.loc.end;
    }
    try out.appendSlice(a, text[at..]);
    return out.items;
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

/// The module names a source file may import. Any other is one these tests cannot see into. Which
/// file may import `device` and `kline_device`: `cableModuleBreaks`.
const known_modules = [_][]const u8{ "std", "builtin", "kline", "ediabasd", "build_options", "cli_options", "job_cases_options", "device", "kline_device" };

/// Off only while a test asks `importsOf` for a refusal it expects, so that a passing test prints
/// nothing (the build reports any output of a test binary as a failed command).
var imports_say_why = true;

fn importsSay(comptime fmt: []const u8, args: anytype) void {
    if (imports_say_why) std.debug.print(fmt, args);
}

fn importsOf(a: std.mem.Allocator, f: Source) !Imports {
    return importsOfMasked(a, f, null);
}

/// `importsOf`, leaving out each import whose `@import` token `skip` marks (testOnly's mask).
fn importsOfMasked(a: std.mem.Allocator, f: Source, skip: ?[]const bool) !Imports {
    const toks = try tokensOf(a, f.text);
    var files: std.ArrayList([]const u8) = .empty;
    var mods: std.ArrayList(@typeInfo(@FieldType(Imports, "modules")).pointer.child) = .empty;
    const here = std.fs.path.dirnamePosix(f.path) orelse "";
    for (toks, 0..) |tok, i| {
        if (tok.tag != .builtin or !std.mem.eql(u8, tokenText(f.text, tok), "@" ++ "import")) continue;
        if (skip) |m| if (m[i]) continue;
        if (i + 3 >= toks.len or toks[i + 1].tag != .l_paren or toks[i + 2].tag != .string_literal or toks[i + 3].tag != .r_paren) {
            importsSay("{s}: an import this test cannot read\n", .{f.path});
            return error.TestUnexpectedResult;
        }
        const target = try literal(a, tokenText(f.text, toks[i + 2]));
        if (std.mem.endsWith(u8, target, ".zig") or std.mem.endsWith(u8, target, ".zon")) {
            const resolved = try std.fs.path.resolvePosix(a, &.{ here, target });
            if (std.mem.startsWith(u8, resolved, "..") or std.fs.path.isAbsolutePosix(resolved)) {
                importsSay("{s}: imports {s}, outside src/\n", .{ f.path, target });
                return error.TestUnexpectedResult;
            }
            try files.append(a, resolved);
            continue;
        }
        for (known_modules) |m| {
            if (std.mem.eql(u8, m, target)) break;
        } else {
            importsSay("{s}: imports the module \"{s}\", which these tests do not know\n", .{ f.path, target });
            return error.TestUnexpectedResult;
        }
        var members: std.ArrayList([]const u8) = .empty;
        if (i + 5 < toks.len and toks[i + 4].tag == .period and toks[i + 5].tag == .identifier) {
            // @import("m").member
            try members.append(a, try identName(a, tokenText(f.text, toks[i + 5])));
        } else if (i >= 3 and toks[i - 1].tag == .equal and toks[i - 2].tag == .identifier and
            (toks[i - 3].tag == .keyword_const or toks[i - 3].tag == .keyword_var) and
            i + 4 < toks.len and toks[i + 4].tag == .semicolon)
        {
            // const n = @import("m"); then every n is n.member.
            const binding = try identName(a, tokenText(f.text, toks[i - 2]));
            for (toks, 0..) |t, j| {
                if (j == i - 2 or t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(f.text, t)), binding)) continue;
                // The same name bound to the same module again (one binding per test, as
                // dev/run_main.zig's tests do): its uses are held all the same.
                if (try bindsModule(a, f.text, toks, j, target)) continue;
                if (j + 2 >= toks.len or toks[j + 1].tag != .period or toks[j + 2].tag != .identifier) {
                    importsSay("{s}: {s} (the module \"{s}\") is used other than as {s}.member\n", .{ f.path, binding, target, binding });
                    return error.TestUnexpectedResult;
                }
                try members.append(a, try identName(a, tokenText(f.text, toks[j + 2])));
            }
        } else {
            importsSay("{s}: the module \"{s}\" is imported in a way this test cannot follow\n", .{ f.path, target });
            return error.TestUnexpectedResult;
        }
        try mods.append(a, .{ .name = target, .members = members.items });
    }
    return .{ .files = files.items, .modules = mods.items };
}

/// Whether the identifier at `j` is the name declared by `const name = @import("module");` (or
/// `var`), the module being `module`.
fn bindsModule(a: std.mem.Allocator, text: [:0]const u8, toks: []const std.zig.Token, j: usize, module: []const u8) !bool {
    if (j == 0 or j + 6 >= toks.len) return false;
    if (toks[j - 1].tag != .keyword_const and toks[j - 1].tag != .keyword_var) return false;
    if (toks[j + 1].tag != .equal or toks[j + 2].tag != .builtin or !std.mem.eql(u8, tokenText(text, toks[j + 2]), "@" ++ "import")) return false;
    if (toks[j + 3].tag != .l_paren or toks[j + 4].tag != .string_literal or toks[j + 5].tag != .r_paren or toks[j + 6].tag != .semicolon) return false;
    return std.mem.eql(u8, try literal(a, tokenText(text, toks[j + 4])), module);
}

fn named(list: []const []const u8, name: []const u8) bool {
    for (list) |n| if (std.mem.eql(u8, n, name)) return true;
    return false;
}

/// The parts of the engine's `kline` that lead to the cable: the session, one of whose fields holds
/// the port and which opens a recording. The port itself, the recordings, the system calls, the pty
/// helpers and the device open are not in that module (build.zig proves that no name reaches them).
const cable_parts = [_][]const u8{ "session", "Session" };

/// The files that may name `cable_parts`: the link, and the recording opener under testing/.
fn mayNameCable(f: Source) bool {
    return f.under("link") or std.mem.eql(u8, f.path, "testing/" ++ "re" ++ "play.zig");
}

test "importsOf: a module bound to one name in several places is followed at each binding" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const twice: [:0]const u8 = "test { const k = @import(\"kline\"); _ = k.Session; }\ntest { const k = @import(\"kline\"); _ = k.port; }\n";
    const got = try importsOf(a, .{ .path = "x.zig", .text = twice, .decoded = twice });
    // Each of the two bindings follows every use of the name: both members, at each.
    try std.testing.expectEqual(2, got.modules.len);
    for (got.modules) |m| {
        try std.testing.expectEqualStrings("kline", m.name);
        try std.testing.expectEqual(2, m.members.len);
        try std.testing.expectEqualStrings("Session", m.members[0]);
        try std.testing.expectEqualStrings("port", m.members[1]);
    }
    // Any other use of the name is still refused, as before: here the name bound again to
    // another module (merge review, Minor 5).
    const other: [:0]const u8 = "test { const k = @import(\"kline\"); _ = k.Session; }\ntest { const k = @import(\"std\"); _ = k.mem; }\n";
    imports_say_why = false;
    defer imports_say_why = true;
    try std.testing.expectError(error.TestUnexpectedResult, importsOf(a, .{ .path = "x.zig", .text = other, .decoded = other }));
}

/// The device opener (plan 5, task 15): the one file outside the link and the recording opener
/// that names libkline's session, and the only one that names its device open.
const device_file = "service/device.zig";

/// The name of device.zig's device open, from pieces (no test may hold it whole).
const open_device_name = "open_" ++ "device";

/// What src/service/device.zig may name of libkline (`k.X` or `k.X.Y`): the session type, the
/// open's errors and their reasons, and the cable lookup. Nothing of the recordings. The device
/// open is in a module of its own, which holds nothing else (kline/src/device.zig).
const device_kline_names = [_][]const u8{ "Session", "session.OpenError", "session.reasonOf", "session.Reason", "identity.findCable" };

test "D1: only src/link/, src/testing/replay.zig and src/service/device.zig name the parts of libkline that open the cable" {
    // Catches, outside those files: libkline's module name, a period and one of the parts, written
    // out (in code or a comment), the libkline module imported under another name and used as `k.Session`, the
    // module passed on or aliased (refused: the test could not follow it), a module these tests
    // do not know (refused), and an import through a path that leaves src/. In device.zig: any
    // libkline name but `device_kline_names`, and any reflection builtin or `meta`. Cannot see: a
    // member named at compile time (`@field(k, "Ses" ++ "sion")`), or libkline's session reached
    // through a public type of the link (`*Session` in obd.OpenResult). The symbol check in
    // src/main.zig keeps both out of the installed executable but its one device open, and
    // src/testing/symbols.zig keeps a device open out of every other binary. Escaped identifiers
    // are decoded before the scan.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var named_in_link: usize = 0;
    var named_in_device: usize = 0;
    var found: usize = 0;
    for (try readSources(a)) |f| {
        if (!f.isZig()) continue;
        const kline_members = (try importsOf(a, f)).members("kline");
        const is_device = std.mem.eql(u8, f.path, device_file);
        for (cable_parts) |part| {
            const needle = try std.mem.concat(a, u8, &.{ "kl" ++ "ine.", part });
            const names = f.holds(needle) or named(kline_members, part);
            if (!names) continue;
            if (mayNameCable(f)) {
                named_in_link += 1;
            } else if (is_device) {
                named_in_device += 1;
            } else {
                found += 1;
                std.debug.print("{s} names libkline's {s}\n", .{ f.path, part });
            }
        }
        if (!is_device) continue;
        for (try klineNames(a, f)) |n| if (!named(&device_kline_names, n)) {
            found += 1;
            std.debug.print("{s} names libkline's {s}\n", .{ f.path, n });
        };
        const toks = try tokensOf(a, f.text);
        for (toks, 0..) |t, i| {
            if (t.tag == .builtin and named(&reflection_builtins, tokenText(f.text, t))) {
                found += 1;
                std.debug.print("{s} uses {s}\n", .{ f.path, tokenText(f.text, t) });
            }
            if (t.tag == .identifier and i > 0 and toks[i - 1].tag == .period and std.mem.eql(u8, try identName(a, tokenText(f.text, t)), "meta")) {
                found += 1;
                std.debug.print("{s} uses .meta\n", .{f.path});
            }
        }
    }
    try std.testing.expectEqual(0, found);
    // The scan sees what it looks for: link/obd.zig and testing/replay.zig name the session, and
    // so does the device opener.
    try std.testing.expect(named_in_link >= 2);
    try std.testing.expect(named_in_device >= 1);
}

/// What device.zig does that breaks "names libkline's device open once, as `open_device`, and that
/// nowhere else", or null.
fn openNamingBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const toks = try tokensOf(a, text);
    const module = "kl" ++ "ine_device";
    if (tokenRuns(text, toks, &.{ "pub", "const", open_device_name, ":", "OpenDeviceFn", "=", module, ".", "open" ++ "Device", ";" }) != 1)
        return "does not declare open_device as libkline's device open";
    var of_module: usize = 0;
    var of_open: usize = 0;
    for (toks) |t| switch (t.tag) {
        .identifier => {
            const id = try identName(a, tokenText(text, t));
            if (std.mem.eql(u8, id, module)) of_module += 1;
            if (std.mem.eql(u8, id, open_device_name)) of_open += 1;
        },
        // The module's import is its one string.
        .string_literal => if (std.mem.eql(u8, try literal(a, tokenText(text, t)), module)) {
            of_module += 1;
        },
        else => {},
    };
    // `const m = @import("m");` and the declaration.
    if (of_module != 3) return "names libkline's device open other than in open_device's declaration";
    if (of_open != 1) return "names open_device other than in its declaration";
    return null;
}

test "src/service/device.zig names libkline's device open once, as open_device, and calls neither" {
    // That no other module can name them is the compiler's: none but device.zig's is given
    // `kline_device`, only the installed executable's is given `device`, and device.zig's own tests
    // are built without the open (build.zig, `boundary`). A module is a root file and every file it
    // imports by path, so that device.zig's is device.zig alone is the next test's. This one reads
    // that file: outside the one declaration that main.zig hands to `Device.init`, it names the open
    // nowhere, so that nothing in it opens the cable but through a Device ("Device.init is the only
    // function in device.zig …"), and main.zig is handed no second name.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text = (sourceAt(try readSources(a), device_file) orelse return error.TestUnexpectedResult).text;
    if (try openNamingBreaks(a, text)) |why| {
        std.debug.print("{s} {s}\n", .{ device_file, why });
        return error.TestUnexpectedResult;
    }
    const module = "kl" ++ "ine_device";
    const again = "names libkline's device open other than in open_device's declaration";
    const elsewhere = "names open_device other than in its declaration";
    for ([_]struct { add: []const u8, why: []const u8 }{
        .{ .add = "\nconst again = " ++ module ++ ".open" ++ "Device;\n", .why = again },
        .{ .add = "\nconst again = @import(\"" ++ module ++ "\").open" ++ "Device;\n", .why = again },
        .{ .add = "\nconst again = @\"kline_dev\\x69ce\";\n", .why = again },
        .{ .add = "\npub const again = " ++ open_device_name ++ ";\n", .why = elsewhere },
        .{ .add = "\npub fn f() void { _ = @\"open_dev\\x69ce\"; }\n", .why = elsewhere },
        .{ .add = "\ntest { _ = " ++ open_device_name ++ "; }\n", .why = elsewhere },
    }) |m| {
        const why = try openNamingBreaks(a, try std.mem.concatWithSentinel(a, u8, &.{ text, m.add }, 0)) orelse {
            std.debug.print("not caught: {s}\n", .{m.add});
            return error.TestUnexpectedResult;
        };
        try std.testing.expectEqualStrings(m.why, why);
    }
}

/// What each `@import` of `text` names, a file or a module, tests included. One this cannot read
/// (not a string literal) fails the test.
fn importTargets(a: std.mem.Allocator, text: [:0]const u8) ![]const []const u8 {
    const toks = try tokensOf(a, text);
    var out: std.ArrayList([]const u8) = .empty;
    for (toks, 0..) |t, i| {
        if (t.tag != .builtin or !std.mem.eql(u8, tokenText(text, t), "@" ++ "import")) continue;
        if (i + 3 >= toks.len or toks[i + 1].tag != .l_paren or toks[i + 2].tag != .string_literal or toks[i + 3].tag != .r_paren) return error.TestUnexpectedResult;
        try out.append(a, try literal(a, tokenText(text, toks[i + 2])));
    }
    return out.items;
}

/// What device.zig may import: modules, and no file.
const device_imports = [_][]const u8{ "std", "builtin", "ediabasd", "kline", "kl" ++ "ine_device" };
/// The builtins device.zig may use, an allow-list: none that brings in a file (`@embedFile`,
/// `@cImport`) or a symbol by name (`@extern`).
const device_builtins = [_][]const u8{ "@import", "@alignCast", "@ptrCast", "@divFloor", "@memcpy", "@min" };

/// What `files` do that lets a file other than device.zig have libkline's device open, or one other
/// than main.zig have the opener, or null. build.zig gives a module to a root file, and the compiler
/// to every file that root imports by path: which file names it is held here.
fn cableModuleBreaks(a: std.mem.Allocator, files: []const Source) !?[]const u8 {
    for (files) |f| {
        if (!f.isZig()) continue;
        const is_device = std.mem.eql(u8, f.path, device_file);
        for (try importTargets(a, f.text)) |target| {
            if (!is_device and std.mem.eql(u8, target, "kl" ++ "ine_device")) return "imports libkline's device open outside device.zig";
            if (!std.mem.eql(u8, f.path, "main.zig") and std.mem.eql(u8, target, "device")) return "imports the device opener outside main.zig";
            if (is_device and !named(&device_imports, target)) return "imports a file, or a module not on its list, in device.zig";
        }
        if (!is_device) continue;
        for (try tokensOf(a, f.text)) |t| {
            if (t.tag == .builtin and !named(&device_builtins, tokenText(f.text, t))) return "uses a builtin not on its list in device.zig";
        }
    }
    return null;
}

test "libkline's device open is imported in device.zig only, the opener in main.zig only, and device.zig's module is that one file" {
    // Every .zig file under src/, wherever it lies, tests included. Without these a file beside
    // device.zig that device.zig imports has the open too, and can open the cable before the latch,
    // the gate's identity and the holder check. Zig 0.16 brings a file into a module by `@import`
    // only (`usingnamespace` is gone, and itself took an import).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    if (try cableModuleBreaks(a, files)) |why| {
        std.debug.print("a file under src/ {s}\n", .{why});
        return error.TestUnexpectedResult;
    }
    const module = "kl" ++ "ine_device";
    const open_why = "imports libkline's device open outside device.zig";
    const opener_why = "imports the device opener outside main.zig";
    const file_why = "imports a file, or a module not on its list, in device.zig";
    const builtin_why = "uses a builtin not on its list in device.zig";
    // A new file of its own, or `add` at the end of one there is.
    for ([_]struct { path: []const u8, add: []const u8, why: []const u8 }{
        .{ .path = "service/reopen.zig", .add = "pub fn again() void { _ = @import(\"" ++ module ++ "\").open" ++ "Device; }\n", .why = open_why },
        .{ .path = "service/REOPEN.ZIG", .add = "const k = @import(\"kline_dev\\x69ce\");\n", .why = open_why },
        .{ .path = "testing/cable_rig.zig", .add = "\ntest { _ = @import(\"" ++ module ++ "\"); }\n", .why = open_why },
        .{ .path = "main.zig", .add = "\nconst k = @import(\"" ++ module ++ "\");\n", .why = open_why },
        .{ .path = "main_help.zig", .add = "pub const o = @import(\"device\").open_" ++ "device;\n", .why = opener_why },
        .{ .path = device_file, .add = "\nconst d = @import(\"device\");\n", .why = opener_why },
        .{ .path = device_file, .add = "\nconst reopen = @import(\"reopen.zig\");\n", .why = file_why },
        .{ .path = device_file, .add = "\ntest { _ = @import(\"cable.zig\"); }\n", .why = file_why },
        .{ .path = device_file, .add = "\nconst r = @import(\"root\");\n", .why = file_why },
        .{ .path = device_file, .add = "\nconst t = @embedFile(\"reopen.zig\");\n", .why = builtin_why },
        .{ .path = device_file, .add = "\nconst c = @cImport({});\n", .why = builtin_why },
    }) |m| {
        const old = sourceAt(files, m.path);
        const text = try std.mem.concatWithSentinel(a, u8, &.{ if (old) |f| f.text else "", m.add }, 0);
        const changed: Source = .{ .path = m.path, .text = text, .decoded = try decodedText(a, m.path, text) };
        const more = try std.mem.concat(a, Source, &.{ files, &.{changed} });
        const why = try cableModuleBreaks(a, more) orelse {
            std.debug.print("not caught: {s}: {s}\n", .{ m.path, m.add });
            return error.TestUnexpectedResult;
        };
        try std.testing.expectEqualStrings(m.why, why);
    }
}

/// What kline/src/root.zig (the engine's `kline`) and device.zig (`kline_device`) may take of
/// libkline's core, each item named: a new one is a decision, made here.
const kline_items = [_][]const u8{
    "Session",          "session.Reason",         "session.RefusalInfo",    "session.SentFrame",  "session.OpenError",
    "session.reasonOf", "port.LineSettings",      "port.Parity",            "gate.rule_version",  "gate.list_sha256_12",
    "holders.list",     "cable_state.CableState", "cable_state.cableState", "identity.findCable", "version",
};
const kline_device_items = [_][]const u8{"session.open" ++ "Device"};

/// What a published module of libkline does that could hand on more than its list, or null: it
/// imports anything but the core (once, as `core`) and the standard library, or names of the core
/// anything but an item listed: a file of it whole (`core.gate`) carries every name that file has.
fn publishedBreaks(a: std.mem.Allocator, text: [:0]const u8, items: []const []const u8) !?[]const u8 {
    const toks = try tokensOf(a, text);
    var cores: usize = 0;
    for (try importTargets(a, text)) |target| {
        if (std.mem.eql(u8, target, "kline_core")) cores += 1 else if (!std.mem.eql(u8, target, "std")) return "imports a file, or a module other than libkline's core";
    }
    if (cores != 1 or tokenRuns(text, toks, &.{ "const", "core", "=", "@" ++ "import", "(", "\"kline_core\"", ")", ";" }) != 1)
        return "takes libkline's core other than once, as core";
    for (toks, 0..) |t, i| {
        if (t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(text, t)), "core")) continue;
        if (i > 0 and toks[i - 1].tag == .keyword_const) continue;
        const why = "names of libkline's core what is not on its list";
        if (i + 2 >= toks.len or toks[i + 1].tag != .period or toks[i + 2].tag != .identifier) return why;
        var name = try identName(a, tokenText(text, toks[i + 2]));
        if (i + 4 < toks.len and toks[i + 3].tag == .period and toks[i + 4].tag == .identifier)
            name = try std.mem.concat(a, u8, &.{ name, ".", try identName(a, tokenText(text, toks[i + 4])) });
        if (!named(items, name)) return why;
    }
    return null;
}

test "libkline's two published modules hand on named items of its core, and no file of it whole" {
    // kline/src/root.zig and device.zig. A file they import by path is in the module the engine is
    // given, and a file of the core exported whole gives the engine every name added to it, one for
    // the port included (`pub const Wire = port.Port;` in gate.zig). What each exports, by name, is
    // its own test's.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const whole = "names of libkline's core what is not on its list";
    const file = "imports a file, or a module other than libkline's core";
    const Module = struct { name: []const u8, items: []const []const u8 };
    for ([_]Module{ .{ .name = "root.zig", .items = &kline_items }, .{ .name = "device.zig", .items = &kline_device_items } }) |m| {
        const path = try std.fs.path.join(a, &.{ try packageDir(), "..", "kline", "src", m.name });
        const text = try std.Io.Dir.cwd().readFileAllocOptions(std.testing.io, path, a, .unlimited, .of(u8), 0);
        if (try publishedBreaks(a, text, m.items)) |why| {
            std.debug.print("kline/src/{s} {s}\n", .{ m.name, why });
            return error.TestUnexpectedResult;
        }
        for ([_]struct { add: []const u8, why: []const u8 }{
            .{ .add = "pub const wire = core.gate;", .why = whole },
            .{ .add = "pub const wire = core.@\"g\\x61te\";", .why = whole },
            .{ .add = "pub const wire = if (!is_test) core.gate else struct {};", .why = whole },
            .{ .add = "pub const wire = core.port.Port;", .why = whole },
            .{ .add = "const c = core; pub const wire = c.gate;", .why = whole },
            .{ .add = "pub const wire = @import(\"kline_core\").gate;", .why = "takes libkline's core other than once, as core" },
            .{ .add = "pub const wire = @import(\"gate.zig\");", .why = file },
        }) |x| {
            const why = try publishedBreaks(a, try std.mem.concatWithSentinel(a, u8, &.{ text, "\n", x.add, "\n" }, 0), m.items) orelse {
                std.debug.print("not caught: {s}\n", .{x.add});
                return error.TestUnexpectedResult;
            };
            try std.testing.expectEqualStrings(x.why, why);
        }
    }
}

/// The field of libkline's Session that holds the port (kline/src/session.zig).
const port_field = "ungated_" ++ "device";
/// The field of device.zig's Device that holds libkline's device open.
const open_field = "open" ++ "_fn";

/// The first file of `files` that holds `word`, but this one and `home`, or null: in code, a comment
/// or a string, as written or with the escapes of an identifier or a string decoded.
fn wordOutside(a: std.mem.Allocator, files: []const Source, word: []const u8, home: ?[]const u8) !?[]const u8 {
    for (files) |f| {
        if (std.mem.eql(u8, f.path, "structure_test.zig")) continue;
        if (home) |h| if (std.mem.eql(u8, f.path, h)) continue;
        if (f.holds(word)) return f.path;
        if (!f.isZig()) continue;
        for (try tokensOf(a, f.text)) |t| {
            if (t.tag == .string_literal and std.mem.indexOf(u8, try literal(a, tokenText(f.text, t)), word) != null) return f.path;
        }
    }
    return null;
}

/// Whether `wordOutside` finds the word in `path` once `add` is at its end.
fn wordCaught(a: std.mem.Allocator, files: []const Source, word: []const u8, home: ?[]const u8, path: []const u8, add: []const u8) !void {
    const f = sourceAt(files, path) orelse return error.TestUnexpectedResult;
    const text = try std.mem.concatWithSentinel(a, u8, &.{ f.text, "\n", add, "\n" }, 0);
    const got = try wordOutside(a, &.{.{ .path = path, .text = text, .decoded = try decodedText(a, path, text) }}, word, home) orelse {
        std.debug.print("not caught: {s}: {s}\n", .{ path, add });
        return error.TestUnexpectedResult;
    };
    try std.testing.expectEqualStrings(path, got);
}

test "no file of the engine names the field of libkline's session that holds the port" {
    // Past that field is the port: its write is not judged by the frame gate, and leaves no symbol
    // the symbol check looks for. Zig has no private fields, so the field has a name used nowhere
    // else, and the word is refused in every file under src/, tests and comments too. Every direct
    // use, capture or literal has to spell it. That no other field or member of the session reaches
    // the port is libkline's own test (kline/src/core.zig). A name built from pieces needs @field or
    // its like, and a field taken by its place needs std.meta, @typeInfo or a standard container:
    // `cableBreaks` and `placeBreaks` hold those in the installed binary's files, but the
    // container. Cannot see that one (std.MultiArrayList), nor the session's memory read through a
    // cast.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    if (try wordOutside(a, files, port_field, null)) |path| {
        std.debug.print("{s} names the port of libkline's session ({s}): use the session's functions\n", .{ path, port_field });
        return error.TestUnexpectedResult;
    }
    // The word is the field's: session.zig has one field that names the port, and it is this one.
    var holds_port: usize = 0;
    for (try sessionMembers(a, try readKlineSession(a))) |m| {
        if (!m.is_fn and std.mem.eql(u8, m.name, port_field)) holds_port += 1;
    }
    try std.testing.expectEqual(1, holds_port);
    for ([_][]const u8{ device_file, "service/engine_runner.zig", "health.zig", "link/live.zig", "testing/cable_rig.zig" }) |path| {
        for ([_][]const u8{
            "fn wire(s: anytype, b: []const u8) void { var n: usize = 0; switch (s." ++ port_field ++ ") { .port => |*p| p.write(b, &n) catch {}, else => {} } }",
            "fn wire(s: anytype) void { _ = &s.@\"ungated\\x5fdevice\"; }",
            "fn wire(s: anytype) void { if (!builtin.is_test) _ = &s." ++ port_field ++ "; }",
            "fn wire(s: anytype) void { _ = &@field(s, \"ungated\\x5fdevice\"); }",
        }) |add| try wordCaught(a, files, port_field, null, path, add);
    }
}

/// What device.zig does with `open_fn` but declare it, set it from init's parameter and call it once,
/// as `self.open_fn(`, or null. That the one call is the open's, and after what: `deviceInitBreaks`.
fn openFieldBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const toks = try tokensOf(a, text);
    var calls: usize = 0;
    for (toks, 0..) |t, i| {
        if (t.tag == .string_literal and std.mem.indexOf(u8, try literal(a, tokenText(text, t)), open_field) != null) return "names open_fn in a string";
        if (t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(text, t)), open_field)) continue;
        if (i == 0 or i + 2 >= toks.len) return "uses open_fn as a value";
        const set = [_][]const u8{ ".", open_field, "=", open_field };
        const setting = tokenRun(text, toks[i - 1 .. @min(toks.len, i + 3)], &set) != null;
        const set_from = i >= 3 and tokenRun(text, toks[i - 3 .. i + 1], &set) != null;
        // Its declarations: a field or a parameter, `open_fn: OpenDeviceFn`.
        const declared = toks[i + 1].tag == .colon and std.mem.eql(u8, tokenText(text, toks[i + 2]), "OpenDeviceFn");
        if (setting or set_from or declared) continue;
        if (toks[i + 1].tag != .l_paren) return "uses open_fn as a value";
        // init's parameter called by its bare name opens before the checks.
        if (i < 3 or toks[i - 3].tag == .period or tokenRun(text, toks[i - 2 .. i + 1], &.{ "self", ".", open_field }) == null) return "calls open_fn other than as self.open_fn";
        calls += 1;
    }
    return if (calls > 1) "calls open_fn more than once" else null;
}

test "a Device's device open is named in device.zig only, and there only declared, set in init and called" {
    // Handed on as a value, or read off a `Device` by another file, it opens the cable before the
    // latch, the gate's identity and the holder check; so does init's parameter, called in init.
    // So it is called once, as `self.open_fn(`; "Device.init is the only function …" holds that
    // this call is the open's, after those checks.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    if (try wordOutside(a, files, open_field, device_file)) |path| {
        std.debug.print("{s} names the device open a Device holds ({s}): only device.zig opens the cable\n", .{ path, open_field });
        return error.TestUnexpectedResult;
    }
    const text = (sourceAt(files, device_file) orelse return error.TestUnexpectedResult).text;
    if (try openFieldBreaks(a, text)) |why| {
        std.debug.print("{s} {s}\n", .{ device_file, why });
        return error.TestUnexpectedResult;
    }
    for ([_][]const u8{ "health.zig", "main.zig", "service/cable.zig", "testing/cable_rig.zig" }) |path| {
        for ([_][]const u8{
            "pub fn early(d: anytype) void { _ = d." ++ open_field ++ "(d.gpa, \"/dev/x\", null, null, 1) catch {}; }",
            "pub fn early(d: anytype) void { _ = d.@\"open\\x5ffn\"; }",
            "pub fn early(d: anytype) void { if (!builtin.is_test) _ = d." ++ open_field ++ "; }",
            "pub fn early(d: anytype) void { _ = @field(d, \"open\\x5ffn\"); }",
        }) |add| try wordCaught(a, files, open_field, device_file, path, add);
    }
    const value = "uses open_fn as a value";
    for ([_]struct { add: []const u8, why: []const u8 }{
        .{ .add = "fn f(d: *Device) void { health.early(d." ++ open_field ++ "); }", .why = value },
        .{ .add = "fn f(d: *Device) void { health.early(d.@\"open\\x5ffn\"); }", .why = value },
        .{ .add = "fn f(d: *Device) void { if (!builtin.is_test) health.early(d." ++ open_field ++ "); }", .why = value },
        .{ .add = "fn f(d: *Device) void { const o = d." ++ open_field ++ "; _ = o; }", .why = value },
        .{ .add = "fn f(d: *Device) void { const o = &d." ++ open_field ++ "; _ = o; }", .why = value },
        .{ .add = "fn f(d: *Device) void { d.other = .{ ." ++ open_field ++ " = d." ++ open_field ++ " }; }", .why = value },
        .{ .add = "fn f(" ++ open_field ++ ": OpenDeviceFn, gpa: Allocator) void { if (!builtin.is_test) _ = " ++ open_field ++ "(gpa, \"/dev/none\", null, null, 1) catch {}; }", .why = "calls open_fn other than as self.open_fn" },
        .{ .add = "fn f(self: *Device) void { _ = self." ++ open_field ++ "(self.gpa, \"/dev/none\", null, null, 1) catch {}; }", .why = "calls open_fn more than once" },
        .{ .add = "const n = \"open\\x5ffn\";", .why = "names open_fn in a string" },
    }) |m| {
        const why = try openFieldBreaks(a, try std.mem.concatWithSentinel(a, u8, &.{ text, "\n", m.add, "\n" }, 0)) orelse {
            std.debug.print("not caught: {s}\n", .{m.add});
            return error.TestUnexpectedResult;
        };
        try std.testing.expectEqualStrings(m.why, why);
    }
}

test "nothing names libkline's C entry points that open" {
    // An `extern fn` needs no module, so the compiler does not refuse one; it links only if
    // libkline's C ABI is linked too, which build.zig's rules refuse. Every file under src/ and
    // build.zig, in code or a comment.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const needle = "kline" ++ "_open";
    var found: usize = 0;
    for ([_][]const Source{ try readSources(a), try readPackageZig(a) }) |files| for (files) |f| {
        if (!f.holds(needle)) continue;
        found += 1;
        std.debug.print("{s} names {s}\n", .{ f.path, needle });
    };
    try std.testing.expectEqual(0, found);
    const text: [:0]const u8 = "extern fn @\"kline\\x5fopen\"() void;";
    try std.testing.expect((Source{ .path = "x.zig", .text = text, .decoded = try decodedText(a, "x.zig", text) }).holds(needle));
}

test "front.zig holds no no_interpreter" {
    // Plan 5, task 15: the answer for a front given no cable is gone with that front
    // (front.Options.cable has no default), and so is its word, in code and comments; plan 11
    // checks the same with `grep -c` on front.zig, so the test lives here, not there. The word is
    // built from pieces, so that this file does not hold it.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const front_zig = sourceAt(try readSources(a), "front.zig") orelse return error.TestUnexpectedResult;
    try std.testing.expectEqual(0, std.mem.count(u8, front_zig.text, "no_" ++ "interpreter"));
    try std.testing.expect(std.mem.indexOf(u8, front_zig.text, "fn runJobs(") != null);
}

/// A function declared in a file: its name, the struct it is a member of (null at the top),
/// its parameter types (white space removed), and whether only tests reach it.
const FnDecl = struct { name: []const u8, parent: ?[]const u8, params: []const []const u8, body: Span, in_tests: bool };

/// The functions of `text`, read with the tokenizer: `fn name(…)` with each parameter's type,
/// and the struct they are declared in (`const Name = struct {`), one level deep.
fn fnDecls(a: std.mem.Allocator, path: []const u8, text: [:0]const u8) ![]const FnDecl {
    const toks = try tokensOf(a, text);
    const mask = try testOnlyWide(a, path, text, toks);
    var out: std.ArrayList(FnDecl) = .empty;
    // The open structs: name and the depth of their `{`.
    var structs: std.ArrayList(struct { name: []const u8, depth: usize }) = .empty;
    var depth: usize = 0;
    for (toks, 0..) |t, i| {
        switch (t.tag) {
            .l_brace => {
                depth += 1;
                if (i >= 4 and toks[i - 1].tag == .keyword_struct and toks[i - 2].tag == .equal and toks[i - 3].tag == .identifier and toks[i - 4].tag == .keyword_const)
                    try structs.append(a, .{ .name = try identName(a, tokenText(text, toks[i - 3])), .depth = depth });
            },
            .r_brace => {
                if (structs.items.len > 0 and structs.items[structs.items.len - 1].depth == depth) _ = structs.pop();
                depth -|= 1;
            },
            .keyword_fn => if (i + 2 < toks.len and toks[i + 1].tag == .identifier and toks[i + 2].tag == .l_paren) {
                const args = try callArgs(a, toks, i + 2) orelse return error.TestUnexpectedResult;
                var params: std.ArrayList([]const u8) = .empty;
                for (args) |arg| {
                    // `name: Type`: the type, from the token after the colon.
                    var from = arg.start;
                    if (arg.end > arg.start + 1 and toks[arg.start].tag == .identifier and toks[arg.start + 1].tag == .colon) from = arg.start + 2;
                    try params.append(a, try spanText(a, text, toks, .{ .start = from, .end = arg.end }));
                }
                // The body: from the `{` after the parameter list's `)`, to its `}`.
                const close = if (args.len == 0) i + 3 else args[args.len - 1].end;
                var j = close + 1;
                while (j < toks.len and toks[j].tag != .l_brace and toks[j].tag != .semicolon) : (j += 1) {}
                var body: Span = .{ .start = j, .end = j };
                if (j < toks.len and toks[j].tag == .l_brace) {
                    var d: usize = 0;
                    var k = j;
                    while (k < toks.len) : (k += 1) switch (toks[k].tag) {
                        .l_brace => d += 1,
                        .r_brace => {
                            d -= 1;
                            if (d == 0) break;
                        },
                        else => {},
                    };
                    body = .{ .start = j, .end = k };
                }
                try out.append(a, .{
                    .name = try identName(a, tokenText(text, toks[i + 1])),
                    .parent = if (structs.items.len > 0) structs.items[structs.items.len - 1].name else null,
                    .params = params.items,
                    .body = body,
                    .in_tests = mask[i],
                });
            },
            else => {},
        }
    }
    return out.items;
}

/// What device.zig does that breaks "Device.init is the only function that takes an
/// OpenDeviceFn, and it also takes a latch, a gate identity and a holder check", or null.
/// Outside its tests: one function takes `OpenDeviceFn` (or a function type that returns
/// libkline's session), `Device.init`, whose parameters also hold `*latch.Latch`,
/// `health.Gate` and `HoldersFn`; `open_fn` is set (`.open_fn =`) only in it; and the open
/// calls `open_fn` once, after it has read the latch, asked whether the latch's folder can be
/// written, then the gate, the port and the holder check, in that order.
fn deviceInitBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const toks = try tokensOf(a, text);
    const mask = try testOnlyWide(a, device_file, text, toks);
    var takers: usize = 0;
    var init_body: ?Span = null;
    var open_body: ?Span = null;
    for (try fnDecls(a, device_file, text)) |d| {
        if (d.in_tests) continue;
        if (d.parent != null and std.mem.eql(u8, d.parent.?, "Device") and std.mem.eql(u8, d.name, "openFn")) open_body = d.body;
        var takes = false;
        // OpenDeviceFn, or any function type that answers libkline's session.
        for (d.params) |p| {
            if (std.mem.indexOf(u8, p, "OpenDeviceFn") != null or (std.mem.indexOf(u8, p, "fn(") != null and std.mem.indexOf(u8, p, "Session") != null)) takes = true;
        }
        if (!takes) continue;
        takers += 1;
        if (d.parent == null or !std.mem.eql(u8, d.parent.?, "Device") or !std.mem.eql(u8, d.name, "init")) return "has a function other than Device.init that takes an OpenDeviceFn";
        for ([_][]const u8{ "*latch.Latch", "health.Gate", "HoldersFn" }) |want| {
            if (!named(d.params, want)) return "has a Device.init that does not take a latch, a gate identity and a holder check";
        }
        init_body = d.body;
    }
    if (takers != 1) return "has no Device.init that takes an OpenDeviceFn";
    const body = open_body orelse return "has no Device.openFn this test knows";
    // `.open_fn =` only in init's body.
    for (toks, 0..) |t, i| {
        if (mask[i] or t.tag != .period or i + 2 >= toks.len or toks[i + 2].tag != .equal) continue;
        if (!std.mem.eql(u8, try identName(a, tokenText(text, toks[i + 1])), "open_fn")) continue;
        if (i < init_body.?.start or i > init_body.?.end) return "sets open_fn outside Device.init";
    }
    // In the open: `latch.current`, `latch.folderWritable`, `gate.matches`, `port(`, `holders_fn(`, then `open_fn(`.
    const steps = [_][2][]const u8{ .{ "latch", "current" }, .{ "latch", "folderWritable" }, .{ "gate", "matches" }, .{ "self", "port" }, .{ "self", "holders_fn" }, .{ "self", "open_fn" } };
    var next: usize = 0;
    var calls: usize = 0;
    var i = body.start;
    while (i + 2 < body.end) : (i += 1) {
        if (toks[i].tag != .identifier or toks[i + 1].tag != .period or toks[i + 2].tag != .identifier) continue;
        const left = try identName(a, tokenText(text, toks[i]));
        const right = try identName(a, tokenText(text, toks[i + 2]));
        if (std.mem.eql(u8, right, "open_fn")) calls += 1;
        if (next < steps.len and std.mem.eql(u8, left, steps[next][0]) and std.mem.eql(u8, right, steps[next][1])) next += 1;
    }
    // `.open_fn` read only in init and the open.
    for (toks, 0..) |t, k| {
        if (mask[k] or t.tag != .identifier or k == 0 or toks[k - 1].tag != .period) continue;
        if ((k >= body.start and k <= body.end) or (k >= init_body.?.start and k <= init_body.?.end)) continue;
        if (std.mem.eql(u8, try identName(a, tokenText(text, t)), "open_fn")) return "uses open_fn outside Device.init and the open";
    }
    if (next != steps.len or calls != 1) return "opens other than after the latch, the latch folder's writability, the gate, the port and the holder check, once";
    return null;
}

test "Device.init is the only function in device.zig that takes an OpenDeviceFn, and it also takes a latch, a gate identity and a holder check" {
    // Its parameter list, read from the source (`deviceInitBreaks`); then mutations, each caught
    // for the reason it gives. With "open_device is named in device.zig and main.zig only", the
    // device is reached only through this constructor: a Device's fields have no defaults (but
    // the tests' seams, `void` outside a test build, and the remembered holder answer with its
    // lock, which start empty), so a struct literal elsewhere would have to name all three too.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    const text = (sourceAt(files, device_file) orelse return error.TestUnexpectedResult).text;
    if (try deviceInitBreaks(a, text)) |why| {
        std.debug.print("{s} {s}\n", .{ device_file, why });
        return error.TestUnexpectedResult;
    }
    const sig = "pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, l: *latch.Latch, gate: health.Gate, log: ?*std.Io.Writer, holders_fn: HoldersFn, open_fn: OpenDeviceFn) Device {";
    const holder_step = "switch (self.holders_fn(self.io, scratch.allocator(), p) catch return .{ .failed = .locked }) {";
    // The folder check, whole: its warning and its return go with it.
    const folder_step = "if (!self.latch.folderWritable()) {\n" ++
        "            self.warn(\"ediabasd: the latch folder of {s} cannot be written; the cable is not opened\\n\", .{latch_path});\n" ++
        "            return .{ .failed = .gate_refused };\n" ++
        "        }";
    // The gate check, whole: its warning and its return go with it.
    const gate_step = "if (!self.gate.matches) {\n" ++
        "            self.warn(\"ediabasd: the frame gate is not this engine's own ({s}); the cable is not opened\\n\", .{self.gate.problem orelse \"no reason given\"});\n" ++
        "            return .{ .failed = .gate_refused };\n" ++
        "        }";
    const M = struct { from: []const u8, to: []const u8, why: []const u8 };
    for ([_]M{
        .{ .from = sig, .to = "pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, gate: health.Gate, log: ?*std.Io.Writer, holders_fn: HoldersFn, open_fn: OpenDeviceFn) Device {", .why = "has a Device.init that does not take a latch, a gate identity and a holder check" },
        .{ .from = sig, .to = "pub fn init(io: std.Io, gpa: Allocator, cfg: config.Config, l: *latch.Latch, gate: health.Gate, open_fn: OpenDeviceFn) Device {", .why = "has a Device.init that does not take a latch, a gate identity and a holder check" },
        .{ .from = sig, .to = "pub fn bare(o: OpenDeviceFn) void { _ = o; } " ++ sig, .why = "has a function other than Device.init that takes an OpenDeviceFn" },
        .{ .from = "fn findCable(", .to = "pub fn raw(o: *const fn () anyerror!*kl" ++ "ine.Session) void { _ = o; } fn findCable(", .why = "has a function other than Device.init that takes an OpenDeviceFn" },
        .{ .from = "    fn port(self: *Device", .to = "    pub fn swap(self: *Device, o: anytype) void { self.open_fn = o; }\n    fn port(self: *Device", .why = "sets open_fn outside Device.init" },
        .{ .from = holder_step, .to = "_ = self.open_fn; " ++ holder_step, .why = "opens other than after the latch, the latch folder's writability, the gate, the port and the holder check, once" },
        .{ .from = gate_step, .to = "", .why = "opens other than after the latch, the latch folder's writability, the gate, the port and the holder check, once" },
        .{ .from = holder_step, .to = "switch (Holders.none) {", .why = "opens other than after the latch, the latch folder's writability, the gate, the port and the holder check, once" },
        .{ .from = folder_step, .to = "", .why = "opens other than after the latch, the latch folder's writability, the gate, the port and the holder check, once" },
    }) |m| {
        const at = std.mem.indexOf(u8, text, m.from) orelse {
            std.debug.print("{s} no longer holds {s}\n", .{ device_file, m.from });
            return error.TestUnexpectedResult;
        };
        const mutated = try std.mem.concatWithSentinel(a, u8, &.{ text[0..at], m.to, text[at + m.from.len ..] }, 0);
        const why = try deviceInitBreaks(a, mutated) orelse {
            std.debug.print("not caught: {s}\n", .{m.to});
            return error.TestUnexpectedResult;
        };
        if (!std.mem.eql(u8, m.why, why)) {
            std.debug.print("{s}: caught as \"{s}\", not \"{s}\"\n", .{ m.to, why, m.why });
            return error.TestUnexpectedResult;
        }
    }
}

/// The pieces of each needle in src/main.zig's `device_opens` list, read from its source: main.zig
/// cannot import src/testing/symbols.zig (main.zig names nothing of testing/, tests included),
/// so it keeps its own copy, which this reads as written.
fn mainDeviceOpens(a: std.mem.Allocator, text: [:0]const u8) ![]const []const []const u8 {
    const head = "const device_opens = [_][]const []const u8{";
    const at = std.mem.indexOf(u8, text, head) orelse return error.TestUnexpectedResult;
    if (std.mem.indexOfPos(u8, text, at + head.len, head) != null) return error.TestUnexpectedResult;
    var t = std.zig.Tokenizer.init(text);
    t.index = at + head.len;
    var out: std.ArrayList([]const []const u8) = .empty;
    var group: ?std.ArrayList([]const u8) = null;
    while (true) {
        const tok = t.next();
        switch (tok.tag) {
            // `&.{` opens a needle; its `}` closes it; the list's own `}` ends the list.
            .ampersand => {
                if (group != null or t.next().tag != .period or t.next().tag != .l_brace) return error.TestUnexpectedResult;
                group = .empty;
            },
            .string_literal => {
                var g = &(group orelse return error.TestUnexpectedResult);
                try g.append(a, try std.zig.string_literal.parseAlloc(a, text[tok.loc.start..tok.loc.end]));
            },
            .comma => {},
            .r_brace => if (group) |*g| {
                try out.append(a, try g.toOwnedSlice(a));
                group = null;
            } else return out.toOwnedSlice(a),
            else => return error.TestUnexpectedResult,
        }
    }
}

test "the device-open needles are one list in two places: testing/symbols.zig and main.zig" {
    // The symbol check's needles (testing/symbols.zig's `device_opens`) are the list. main.zig's
    // copy (for the installed executable, read whole) must hold the same pieces in the same order. A
    // needle added to one copy and not the other fails here.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const list = symbols.device_opens;
    const main_zig = for (try readSources(a)) |f| {
        if (std.mem.eql(u8, f.path, "main.zig")) break f;
    } else return error.TestUnexpectedResult;
    const in_main = try mainDeviceOpens(a, main_zig.text);
    try std.testing.expectEqual(list.len, in_main.len);
    for (list, in_main) |want, got| {
        try std.testing.expectEqual(want.len, got.len);
        for (want, got) |w, g| try std.testing.expectEqualStrings(w, g);
    }
}

test "every function the symbol checks look for is noinline" {
    // In ReleaseSafe a function called from one place is inlined into its caller, and its name
    // leaves the symbol table: a device open linked into a binary would then pass the check
    // unseen. Each function the device needles (testing/symbols.zig, main.zig) and main.zig's
    // recording needles name is declared `noinline`, so a binary that links it keeps its name;
    // so is the device opener's open, which main.zig's check requires the installed binary to
    // hold (plan 5, task 15).
    // Files are from the repository root; names are built from pieces, as the needles are.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Decl = struct { file: []const []const u8, name: []const u8 };
    const decls = [_]Decl{
        // session.zig's device opens and the port's (device_opens[0] and [1]); the C entry
        // point, device_opens[2], is an `export`, which keeps its name.
        .{ .file = &.{ "kline", "src", "session.zig" }, .name = "open" ++ "Device" },
        .{ .file = &.{ "kline", "src", "session.zig" }, .name = "open" ++ "DeviceOpts" },
        .{ .file = &.{ "kline", "src", "port.zig" }, .name = "op" ++ "en" },
        // The session's recording opens and the recording loader. The recording writer is no
        // needle since plan 5, task 15: the installed binary links it, for the device open's
        // recordDir.
        .{ .file = &.{ "kline", "src", "session.zig" }, .name = "open" ++ "Re" ++ "play" },
        .{ .file = &.{ "kline", "src", "session.zig" }, .name = "open" ++ "Re" ++ "playOpts" },
        .{ .file = &.{ "kline", "src", "recording.zig" }, .name = "lo" ++ "ad" },
        // The recording opener under testing/ and the dev build's cable maker.
        .{ .file = &.{ "ediabasd", "src", "testing", "re" ++ "play.zig" }, .name = "open" ++ "Session" },
        .{ .file = &.{ "ediabasd", "src", "dev", "re" ++ "play_cable.zig" }, .name = "from" ++ "Config" },
        // The device opener's open, which main.zig's check requires (`device.Device.openFn`).
        .{ .file = &.{ "ediabasd", "src", "service", "device.zig" }, .name = "open" ++ "Fn" },
    };
    // The device needles this list covers: a needle added to testing/symbols.zig's list fails
    // here until its function is added above.
    try std.testing.expectEqual(3, symbols.device_opens.len);
    const root = try std.fs.path.join(a, &.{ try packageDir(), ".." });
    for (decls) |d| {
        const path = try std.fs.path.join(a, &.{ root, try std.fs.path.join(a, d.file) });
        const text = try std.Io.Dir.cwd().readFileAlloc(std.testing.io, path, a, .unlimited);
        const fn_decl = try std.mem.concat(a, u8, &.{ " fn ", d.name, "(" });
        const noinline_decl = try std.mem.concat(a, u8, &.{ " noinline fn ", d.name, "(" });
        if (std.mem.count(u8, text, fn_decl) != 1 or std.mem.count(u8, text, noinline_decl) != 1) {
            std.debug.print("{s}: \"{s}\" is not declared once, `noinline`\n", .{ path, d.name });
            return error.TestUnexpectedResult;
        }
    }
    // And every public open of libkline's session and port, the ones named above and any added
    // later (an `openFd`), is `noinline`: a needle that matches by prefix (`session.Session.open`
    // in src/main.zig) sees it in ReleaseSafe too. Read with the tokenizer: the keywords before
    // `fn` of each `pub` declaration whose name starts with "open".
    for ([_][]const u8{ "session.zig", "port.zig" }) |file| {
        const path = try std.fs.path.join(a, &.{ root, "kline", "src", file });
        const text = try std.Io.Dir.cwd().readFileAllocOptions(std.testing.io, path, a, .unlimited, .of(u8), 0);
        if (try publicOpensNotNoinline(a, text)) |name| {
            std.debug.print("{s}: the public \"{s}\" is not `noinline`\n", .{ path, name });
            return error.TestUnexpectedResult;
        }
    }
}

/// The first `pub` function in `text` whose name starts with "open" and that is not declared
/// `noinline`, or null.
fn publicOpensNotNoinline(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    var toks: std.ArrayList(std.zig.Token) = .empty;
    var t = std.zig.Tokenizer.init(text);
    while (true) {
        const tok = t.next();
        if (tok.tag == .eof) break;
        try toks.append(a, tok);
    }
    const items = toks.items;
    for (items, 0..) |tok, i| {
        if (tok.tag != .keyword_fn or i + 1 >= items.len or items[i + 1].tag != .identifier) continue;
        const name = text[items[i + 1].loc.start..items[i + 1].loc.end];
        if (!std.mem.startsWith(u8, name, "op" ++ "en")) continue;
        // The declaration's head before `fn`: its keywords, back to the first that is not one.
        var is_pub = false;
        var is_noinline = false;
        var k = i;
        while (k > 0) {
            k -= 1;
            switch (items[k].tag) {
                .keyword_pub => is_pub = true,
                .keyword_noinline => is_noinline = true,
                .keyword_inline, .keyword_export, .keyword_extern => {},
                else => break,
            }
        }
        if (is_pub and !is_noinline) return name;
    }
    return null;
}

test "publicOpensNotNoinline finds a public open declared without noinline, whatever else it is" {
    const a = std.testing.allocator;
    var arena = std.heap.ArenaAllocator.init(a);
    defer arena.deinit();
    const aa = arena.allocator();
    try std.testing.expectEqual(null, try publicOpensNotNoinline(aa, "pub noinline fn openA() void {}\nfn openB() void {}\npub fn close() void {}\n"));
    try std.testing.expectEqualStrings("openFd", (try publicOpensNotNoinline(aa, "pub noinline fn openA() void {}\npub fn openFd() void {}\n")).?);
    try std.testing.expectEqualStrings("openX", (try publicOpensNotNoinline(aa, "const S = struct {\n    pub inline fn openX() void {}\n};\n")).?);
}

/// What src/link/ and the recording opener under src/testing/ may name of libkline (`k.X` or
/// `k.X.Y`, k being libkline's module however it is bound): the session type, the reasons and the
/// refusal it answers with, what a recording is opened with, the line settings, and (in the
/// recording opener only) the recording's open. Its recordings are not named there (ruling P4-R10
/// a); its port, its system calls and its pty helpers are not in the module at all
/// (kline/src/root.zig).
const link_kline_names = [_][]const u8{
    "Session",          "session.Reason", "session.RefusalInfo", "session.Re" ++ "playOptions",
    "session.reasonOf", "LineSettings",   "Parity",
    // PR C, task C2: the sent log's frame type (S4), whose frames the link copies out.
                 "session.SentFrame",
};

/// The members of libkline's session the same files may use: what the link's brief consumes.
/// Every other member of the session is refused there, read from kline/src/session.zig, so a
/// member libkline adds is refused until it is listed here.
const link_session_members = [_][]const u8{
    "setConcept",            "setLine", "setDtr",  "setRts",  "setInterByte", "purge",
    "send",                  "receive", "getDsr",  "cancel",  "lastError",    "re" ++ "playMismatch",
    "re" ++ "playRemaining", "close",   "latched", "refusal",
    // Plan 5 task 9: Live.latency (KlineTransport.LastOpenLatency) reads the label a device open
    // leaves on its session.
    "latencyLabel",
    // PR C, task C2: Obd.disconnect copies the session's sent log (S4) before handing it back.
    "sentFrames",
    // README D80: whether the last receive ran out of time with no byte, a yes or no about it.
    "receivedNothing",
};

/// The builtins that name a declaration or a field by a string, or give the type of a value:
/// with any of them, a file could reach libkline's port without naming it.
const reflection_builtins = [_][]const u8{ "@" ++ "field", "@" ++ "typeInfo", "@" ++ "hasDecl", "@" ++ "hasField", "@" ++ "TypeOf", "@" ++ "FieldType", "@" ++ "Type" };

fn readKlineSession(a: std.mem.Allocator) ![:0]const u8 {
    const path = try std.fs.path.join(a, &.{ try packageDir(), "..", "kline", "src", "session.zig" });
    return std.Io.Dir.cwd().readFileAllocOptions(std.testing.io, path, a, .unlimited, .of(u8), 0);
}

/// The members of `pub const Session = struct { … }` in libkline's session.zig, read with the
/// tokenizer: each function's name, and each field's name with whether its type names libkline's
/// port or its recordings (`Port`, `recording`).
const SessionMember = struct { name: []const u8, is_fn: bool, holds_cable: bool };

fn sessionMembers(a: std.mem.Allocator, text: [:0]const u8) ![]const SessionMember {
    const toks = try tokensOf(a, text);
    var start: ?usize = null;
    for (toks, 0..) |t, i| {
        if (i + 4 < toks.len and t.tag == .keyword_pub and toks[i + 1].tag == .keyword_const and
            std.mem.eql(u8, tokenText(text, toks[i + 2]), "Session") and toks[i + 3].tag == .equal and
            toks[i + 4].tag == .keyword_struct)
        {
            start = i + 5;
            break;
        }
    }
    var i = start orelse return error.TestUnexpectedResult;
    if (toks[i].tag != .l_brace) return error.TestUnexpectedResult;
    var out: std.ArrayList(SessionMember) = .empty;
    var depth: usize = 0;
    while (i < toks.len) : (i += 1) {
        switch (toks[i].tag) {
            .l_brace, .l_paren, .l_bracket => depth += 1,
            .r_brace, .r_paren, .r_bracket => {
                depth -= 1;
                if (depth == 0) return out.items;
            },
            else => {},
        }
        if (depth != 1) continue;
        if (toks[i].tag == .keyword_fn and toks[i + 1].tag == .identifier) {
            try out.append(a, .{ .name = try identName(a, tokenText(text, toks[i + 1])), .is_fn = true, .holds_cable = false });
        } else if (toks[i].tag == .identifier and toks[i + 1].tag == .colon and
            (toks[i - 1].tag == .l_brace or toks[i - 1].tag == .r_brace or toks[i - 1].tag == .comma or toks[i - 1].tag == .doc_comment))
        {
            // The field's type and default, to the comma that ends it.
            var holds_cable = false;
            var j = i + 2;
            var d: usize = 0;
            while (j < toks.len) : (j += 1) {
                switch (toks[j].tag) {
                    .l_brace, .l_paren, .l_bracket => d += 1,
                    .r_brace, .r_paren, .r_bracket => if (d == 0) break else {
                        d -= 1;
                    },
                    .comma => if (d == 0) break,
                    .identifier => {
                        const n = tokenText(text, toks[j]);
                        if (std.mem.eql(u8, n, "Port") or std.mem.eql(u8, n, "recording")) holds_cable = true;
                    },
                    else => {},
                }
            }
            try out.append(a, .{ .name = try identName(a, tokenText(text, toks[i])), .is_fn = false, .holds_cable = holds_cable });
        }
    }
    return error.TestUnexpectedResult;
}

/// The member names src/link/ and the recording opener may not write after a period (a member
/// or a decl literal): every function of the session not listed, every field of it that holds
/// the port or a recording, and `open`, the port's own open (which a decl literal, `.open(…)`,
/// can reach with no type named). In the recording opener, the recording's open is allowed.
fn refusedMembers(a: std.mem.Allocator, f: Source, members: []const SessionMember) ![]const []const u8 {
    var out: std.ArrayList([]const u8) = .empty;
    try out.append(a, "open");
    for (members) |m| {
        if (!m.is_fn and !m.holds_cable) continue;
        if (named(&link_session_members, m.name)) continue;
        if (std.mem.eql(u8, f.path, "testing/" ++ "re" ++ "play.zig") and std.mem.eql(u8, m.name, "open" ++ "Re" ++ "playOpts")) continue;
        try out.append(a, m.name);
    }
    return out.items;
}

/// Each `k.X` or `k.X.Y` a file writes, k being libkline's module (bound to a name, or
/// `@import("kline")` itself).
fn klineNames(a: std.mem.Allocator, f: Source) ![]const []const u8 {
    const toks = try tokensOf(a, f.text);
    var bindings: std.ArrayList([]const u8) = .empty;
    for (toks, 0..) |t, i| {
        if (t.tag == .builtin and i + 4 < toks.len and toks[i + 2].tag == .string_literal and
            std.mem.eql(u8, try literal(a, tokenText(f.text, toks[i + 2])), "kline") and
            i >= 2 and toks[i - 1].tag == .equal and toks[i - 2].tag == .identifier)
        {
            try bindings.append(a, try identName(a, tokenText(f.text, toks[i - 2])));
        }
    }
    var out: std.ArrayList([]const u8) = .empty;
    for (toks, 0..) |t, i| {
        var after: usize = undefined;
        if (t.tag == .identifier and named(bindings.items, try identName(a, tokenText(f.text, t)))) {
            if (i + 1 < toks.len and toks[i + 1].tag == .equal) continue; // its declaration
            after = i + 1;
        } else if (t.tag == .builtin and i > 0 and i + 4 < toks.len and toks[i + 2].tag == .string_literal and
            std.mem.eql(u8, try literal(a, tokenText(f.text, toks[i + 2])), "kline"))
        {
            if (toks[i - 1].tag == .equal and toks[i + 4].tag == .semicolon) continue; // bound to a name
            after = i + 4;
        } else continue;
        if (after + 1 >= toks.len or toks[after].tag != .period or toks[after + 1].tag != .identifier) {
            // importsOf refuses this too; said here so that this test stands alone.
            std.debug.print("{s}: libkline's module used other than as k.member\n", .{f.path});
            return error.TestUnexpectedResult;
        }
        var name = try identName(a, tokenText(f.text, toks[after + 1]));
        if (after + 3 < toks.len and toks[after + 2].tag == .period and toks[after + 3].tag == .identifier) {
            name = try std.mem.concat(a, u8, &.{ name, ".", try identName(a, tokenText(f.text, toks[after + 3])) });
        }
        try out.append(a, name);
    }
    return out.items;
}

test "src/link/ and src/testing/replay.zig name only the stated part of libkline, and no reflection" {
    // Catches, in the files that may name libkline's session: any libkline name but those of
    // `link_kline_names` (its `recording`, a bare `session` that an alias could carry further),
    // written out or escaped; any member of the session but those of `link_session_members` (the
    // field that holds its port, which no module boundary hides: Zig has no private fields), after
    // a period, so through an alias of the session type too; `.open`, the port's own open as a decl
    // literal; and every reflection builtin, or `meta` (std.meta), with which a name could be built
    // or a type taken from a value. So nothing these files declare, public or not, is libkline's
    // port or its opener, and no file that imports the link reaches the port through a name the
    // link gives it (ruling P4-R10 a, e). Cannot see: a raw open of the device node through the OS
    // (std.c.open, std.Io.Dir.openFile on /dev/…), which no test here catches (see the residue
    // below the structure tests' introduction).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const members = try sessionMembers(a, try readKlineSession(a));
    // The session has no device open of its own (only `kline_device` exports one), and the reading
    // of session.zig sees what it must: the field holding the port.
    var seen_device_open: usize = 0;
    var seen_cable_field: usize = 0;
    for (members) |m| {
        if (m.is_fn and std.mem.startsWith(u8, m.name, "open" ++ "Device")) seen_device_open += 1;
        if (m.holds_cable) seen_cable_field += 1;
    }
    try std.testing.expectEqual(0, seen_device_open);
    try std.testing.expect(seen_cable_field >= 1);
    var checked: usize = 0;
    var found: usize = 0;
    for (try readSources(a)) |f| {
        if (!f.isZig() or !mayNameCable(f)) continue;
        checked += 1;
        for (try klineNames(a, f)) |n| {
            if (named(&link_kline_names, n)) continue;
            if (std.mem.startsWith(u8, n, "Session.") and !std.mem.startsWith(u8, n, "Session.open")) continue; // a member, held below
            if (std.mem.eql(u8, f.path, "testing/" ++ "re" ++ "play.zig") and std.mem.eql(u8, n, "Session.open" ++ "Re" ++ "playOpts")) continue;
            found += 1;
            std.debug.print("{s} names libkline's {s}\n", .{ f.path, n });
        }
        const refused = try refusedMembers(a, f, members);
        const toks = try tokensOf(a, f.text);
        for (toks, 0..) |t, i| {
            if (t.tag == .builtin and named(&reflection_builtins, tokenText(f.text, t))) {
                found += 1;
                std.debug.print("{s} may name libkline's session and uses {s}\n", .{ f.path, tokenText(f.text, t) });
            }
            if (t.tag != .identifier or i == 0 or toks[i - 1].tag != .period) continue;
            const name = try identName(a, tokenText(f.text, t));
            if (named(refused, name) or std.mem.eql(u8, name, "meta")) {
                found += 1;
                std.debug.print("{s} uses .{s}, which it may not\n", .{ f.path, name });
            }
        }
    }
    try std.testing.expectEqual(0, found);
    // link/live.zig, link/obd.zig, link/obd_test.zig, link/params.zig, testing/replay.zig (task 8
    // added live.zig: 3 became 4; obd.zig's tests moved to obd_test.zig: 4 became 5).
    try std.testing.expectEqual(5, checked);
}

test "every open of libkline's session.zig is a device open or the replay open, each a needle" {
    // Holds the symbol checks' needles (testing/symbols.zig) to libkline as it is: a new opener (say
    // a device open under another name) fails here until a test names it, so that nothing the link
    // exports (its session type) carries an open these tests do not look for (ruling P4-R10 e).
    // The session's own opens are the two of the replay; the two of the device are functions of the
    // file, outside the type. The port's own open is a needle too (`Port`, a period, `open`), and
    // the refused member `.open`.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text = try readKlineSession(a);
    var of_session: usize = 0;
    for (try sessionMembers(a, text)) |m| {
        if (!m.is_fn or !std.mem.startsWith(u8, m.name, "open")) continue;
        of_session += 1;
        if (!std.mem.startsWith(u8, m.name, "open" ++ "Re" ++ "play")) {
            std.debug.print("libkline's session has an open no test looks for: {s}\n", .{m.name});
            return error.TestUnexpectedResult;
        }
    }
    try std.testing.expectEqual(2, of_session);
    var of_file: usize = 0;
    for (try fnDecls(a, "session.zig", text)) |d| {
        if (d.in_tests or d.parent != null or !std.mem.startsWith(u8, d.name, "open")) continue;
        of_file += 1;
        if (!std.mem.startsWith(u8, d.name, "open" ++ "Device")) {
            std.debug.print("libkline's session.zig has an open no test looks for: {s}\n", .{d.name});
            return error.TestUnexpectedResult;
        }
    }
    try std.testing.expectEqual(2, of_file);
}

test "the replay open is named only in src/testing/replay.zig" {
    // Catches libkline's replay open (both of its functions) anywhere else under src/ or in
    // build.zig (libkline's C entry point for it: "nothing names libkline's C entry points that
    // open"). Cannot see a name built at compile time (see the test above).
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

/// Without regard to letter case: on macOS `Link/live.zig` is `link/live.zig`.
fn inNotInstalled(path: []const u8) bool {
    for (not_installed) |d| {
        if (std.ascii.startsWithIgnoreCase(path, d) and path.len > d.len and path[d.len] == '/') return true;
    }
    return false;
}

/// What the installed front may not reach by a non-test import: the folders above. The engine
/// runner and its cable (plan 5, task 9) are no longer on it: since task 10 the front builds
/// the job service, and the engine runner when it is given a cable (main.zig gives none; the
/// main.zig test holds that). Interp and link stay out but through service/ ("front.zig,
/// stdio.zig and health.zig …"). Without regard to letter case, as `inNotInstalled`.
fn unreachableFromFront(path: []const u8) bool {
    return inNotInstalled(path);
}

test "inNotInstalled: a folder in another letter case is the same folder" {
    for ([_][]const u8{ "link/live.zig", "Link/live.zig", "INTER" ++ "P/engine.zig", "Dev/run_jobs.zig", "TESTING/ecu.zig" }) |p| {
        try std.testing.expect(inNotInstalled(p));
    }
    for ([_][]const u8{ "front.zig", "linker/x.zig", "link", "devices.zig" }) |p| {
        try std.testing.expect(!inNotInstalled(p));
    }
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
        const name = try identName(a, tokenText(root.text, toks[i + 2]));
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

/// Which tokens of a file lie in code only its tests reach: a `test` block, or a top-level
/// declaration that no code outside the tests names. A declaration is reached when it is `pub`,
/// `export` or a `comptime` block, or when a reached one names it: an identifier, or a string
/// literal's text (for @field), so this errs towards reached. A declaration nested in a struct
/// is part of its struct. Used so that an import a file makes only for its tests is not counted
/// as the installed binary's.
fn testOnly(a: std.mem.Allocator, path: []const u8, text: [:0]const u8, toks: []const std.zig.Token) ![]bool {
    return testOnlyAs(a, path, text, toks, .narrow);
}

/// The mask of the readers that refuse what could make or hand on a cable (`cableBreaks`,
/// `cliBreaks`, `frontFileBreaks`): when in doubt, not test-only. Any `name` outside the test
/// blocks reached, a member's too (`x.name`, `Me.name`, `me().name`), counts as a use of this
/// file's declaration `name`, whatever names the file (task 11 fix round 2, S1). Its cost: a
/// private helper only tests call is read when some live code has a member of that name.
fn testOnlyWide(a: std.mem.Allocator, path: []const u8, text: [:0]const u8, toks: []const std.zig.Token) ![]bool {
    return testOnlyAs(a, path, text, toks, .wide);
}

/// `narrow`: a member counts only on the file's known names for itself (`ownMember`), for the
/// import walks, where a wider reading reaches test helpers (`testing/best_asm.zig` from
/// interp/). `wide`: every member counts (`testOnlyWide`).
fn testOnlyAs(a: std.mem.Allocator, path: []const u8, text: [:0]const u8, toks: []const std.zig.Token, how: enum { narrow, wide }) ![]bool {
    const Item = struct { start: usize, end: usize, name: ?[]const u8, is_test: bool, root: bool };
    var items: std.ArrayList(Item) = .empty;
    var i: usize = 0;
    while (i < toks.len) {
        const t = toks[i].tag;
        if (t == .eof) break;
        if (t == .doc_comment or t == .container_doc_comment) {
            i += 1;
            continue;
        }
        const start = i;
        var root = false;
        var is_test = false;
        var block_item = false;
        var name: ?[]const u8 = null;
        // The item's head: its keywords and its name.
        var k = i;
        while (k < toks.len) : (k += 1) {
            switch (toks[k].tag) {
                .keyword_pub, .keyword_export => root = true,
                .keyword_extern, .keyword_inline, .keyword_noinline, .keyword_threadlocal, .string_literal => {},
                .keyword_test => {
                    is_test = true;
                    block_item = true;
                    break;
                },
                .keyword_comptime => {
                    root = true;
                    block_item = true;
                    break;
                },
                .keyword_fn => {
                    block_item = true;
                    if (k + 1 < toks.len and toks[k + 1].tag == .identifier) name = try identName(a, tokenText(text, toks[k + 1]));
                    break;
                },
                .keyword_const, .keyword_var => {
                    if (k + 1 < toks.len and toks[k + 1].tag == .identifier) name = try identName(a, tokenText(text, toks[k + 1]));
                    break;
                },
                else => {
                    // Something this reading does not know (usingnamespace, a field): reached.
                    root = true;
                    break;
                },
            }
        }
        // Its end: a `;` outside any bracket, or for a block item the `}` that closes its first
        // block (not followed by `;`).
        // A `{` at depth 0 that opens a type (`struct {`, `union(enum) {`, `error {`, as a
        // function's return type may) is not the block.
        var depth: usize = 0;
        var type_brace = false;
        var j = k;
        const end = while (j < toks.len) : (j += 1) {
            switch (toks[j].tag) {
                .l_brace => {
                    if (depth == 0) type_brace = opensType(toks, j);
                    depth += 1;
                },
                .l_paren, .l_bracket => depth += 1,
                .r_brace => {
                    depth -|= 1;
                    if (depth == 0 and block_item and !type_brace and !(j + 1 < toks.len and toks[j + 1].tag == .semicolon)) break j;
                },
                .r_paren, .r_bracket => depth -|= 1,
                .semicolon => if (depth == 0) break j,
                .eof => break j,
                else => {},
            }
        } else toks.len - 1;
        const listed = if (name) |n| testOnlyPub(path, n) else false;
        try items.append(a, .{ .start = start, .end = end, .name = name, .is_test = is_test, .root = root and !is_test and !listed });
        i = end + 1;
    }
    // The fixed point: names reached from reached items.
    // The names this file binds to itself (`const Me = @This();`), anywhere in it.
    var self_names: std.ArrayList([]const u8) = .empty;
    for (toks, 0..) |t, ti| {
        if (t.tag == .keyword_const and ti + 6 < toks.len and toks[ti + 1].tag == .identifier and toks[ti + 2].tag == .equal and
            toks[ti + 3].tag == .builtin and std.mem.eql(u8, tokenText(text, toks[ti + 3]), "@This") and
            toks[ti + 4].tag == .l_paren and toks[ti + 5].tag == .r_paren)
            try self_names.append(a, try identName(a, tokenText(text, toks[ti + 1])));
    }
    const live = try a.alloc(bool, items.items.len);
    for (items.items, live) |it, *l| l.* = it.root;
    var changed = true;
    while (changed) {
        changed = false;
        var names: std.StringHashMapUnmanaged(void) = .empty;
        for (items.items, live) |it, l| {
            if (!l) continue;
            for (toks[it.start .. it.end + 1], it.start..) |tok, ti| switch (tok.tag) {
                // `x.name` is a member of x, not this file's `name`, unless x is this file under
                // another name (`ownMember`); `name:` is a field, a parameter or a label (none of
                // which may shadow a declaration). A name defined (`fn name`, `const name`,
                // `var name`) is not one used.
                .identifier => if ((ti == 0 or (toks[ti - 1].tag != .keyword_fn and toks[ti - 1].tag != .keyword_const and toks[ti - 1].tag != .keyword_var and
                    (toks[ti - 1].tag != .period or how == .wide)) or
                    try ownMember(a, path, text, toks, ti, self_names.items)) and
                    !(ti + 1 < toks.len and toks[ti + 1].tag == .colon))
                    try names.put(a, try identName(a, tokenText(text, tok)), {}),
                // A string names a declaration only as @field's name.
                .string_literal => if (fieldNameAt(text, toks, ti)) try names.put(a, literal(a, tokenText(text, tok)) catch continue, {}),
                else => {},
            };
        }
        for (items.items, live) |it, *l| {
            if (l.* or it.is_test) continue;
            const n = it.name orelse continue;
            if (names.contains(n)) {
                l.* = true;
                changed = true;
            }
        }
    }
    const mask = try a.alloc(bool, toks.len);
    @memset(mask, false);
    for (items.items, live) |it, l| {
        if (!l) @memset(mask[it.start .. it.end + 1], true);
    }
    return mask;
}

/// Whether the identifier at `ti`, after a `.`, names a declaration of the file it is in: a
/// member of `self`, `Self`, `@This()`, any name the file binds to `@This()` (`self_names`) or
/// the file's import of itself, or a decl literal called with no left operand (`.helper()`).
/// Fix round 1 of task 10 (S6) and of task 11 (S1): such a reference reaches the declaration.
fn ownMember(a: std.mem.Allocator, path: []const u8, text: []const u8, toks: []const std.zig.Token, ti: usize, self_names: []const []const u8) !bool {
    if (ti < 2 or toks[ti - 1].tag != .period) return false;
    const left = toks[ti - 2];
    if (left.tag == .identifier) {
        const l = try identName(a, tokenText(text, left));
        return std.mem.eql(u8, l, "self") or std.mem.eql(u8, l, "Self") or named(self_names, l);
    }
    if (left.tag == .r_paren and ti >= 4 and toks[ti - 3].tag == .l_paren and toks[ti - 4].tag == .builtin) {
        return std.mem.eql(u8, tokenText(text, toks[ti - 4]), "@This");
    }
    // `@import("<this file>").name`, the path read as Zig reads it, without letter case.
    if (left.tag == .r_paren and ti >= 5 and toks[ti - 3].tag == .string_literal and toks[ti - 4].tag == .l_paren and
        toks[ti - 5].tag == .builtin and std.mem.eql(u8, tokenText(text, toks[ti - 5]), "@import"))
    {
        const target = literal(a, tokenText(text, toks[ti - 3])) catch return true;
        return std.ascii.eqlIgnoreCase(try importedPath(a, path, target), path);
    }
    const operand_end = switch (left.tag) {
        .r_paren, .r_bracket, .r_brace, .question_mark, .string_literal, .number_literal, .char_literal, .period_asterisk => true,
        else => false,
    };
    return !operand_end and ti + 1 < toks.len and toks[ti + 1].tag == .l_paren;
}

/// Whether the `{` at `j` opens a container type: after `struct`, `union`, `enum`, `opaque` or
/// `error`, or after their `(…)`.
fn opensType(toks: []const std.zig.Token, j: usize) bool {
    if (j == 0) return false;
    var p = j - 1;
    if (toks[p].tag == .r_paren) {
        var depth: usize = 0;
        while (p > 0) : (p -= 1) {
            switch (toks[p].tag) {
                .r_paren => depth += 1,
                .l_paren => {
                    depth -= 1;
                    if (depth == 0) break;
                },
                else => {},
            }
        }
        if (p == 0) return false;
        p -= 1;
    }
    return switch (toks[p].tag) {
        .keyword_struct, .keyword_union, .keyword_enum, .keyword_opaque, .keyword_error => true,
        else => false,
    };
}

/// Whether the string literal at `ti` is the second argument of an `@field(` call.
fn fieldNameAt(text: []const u8, toks: []const std.zig.Token, ti: usize) bool {
    if (ti == 0 or toks[ti - 1].tag != .comma) return false;
    var depth: usize = 0;
    var j = ti - 1;
    while (j > 0) {
        j -= 1;
        switch (toks[j].tag) {
            .r_paren, .r_brace, .r_bracket => depth += 1,
            .l_brace, .l_bracket => if (depth == 0) return false else {
                depth -= 1;
            },
            .l_paren => if (depth == 0) {
                return j > 0 and toks[j - 1].tag == .builtin and std.mem.eql(u8, tokenText(text, toks[j - 1]), "@" ++ "field");
            } else {
                depth -= 1;
            },
            .comma => if (depth == 0) return false,
            else => {},
        }
    }
    return false;
}

/// The public declarations that only tests use, though other files' tests name them: each
/// takes `std.testing.allocator`, which compiles only in a test build, so no binary but a
/// test holds it. Read as not reached unless the file's own code names them.
const test_only_pub = [_]struct { path: []const u8, name: []const u8 }{
    .{ .path = "inter" ++ "p/operand.zig", .name = "TestRig" },
};

fn testOnlyPub(path: []const u8, name: []const u8) bool {
    for (test_only_pub) |t| if (std.mem.eql(u8, t.path, path) and std.mem.eql(u8, t.name, name)) return true;
    return false;
}

/// The imports of `f` that are not in code only its tests reach.
fn installedImportsOf(a: std.mem.Allocator, f: Source) !Imports {
    const toks = try tokensOf(a, f.text);
    return importsOfMasked(a, f, try testOnly(a, f.path, f.text, toks));
}

/// Whether `path` is a file that may import the interpreter or the link by a non-test import:
/// a file of either, or the job service's files that name them (case-blind).
fn mayReachEngine(path: []const u8) bool {
    if (std.ascii.startsWithIgnoreCase(path, "inter" ++ "p/") or std.ascii.startsWithIgnoreCase(path, "link/")) return true;
    for (service_names_interp) |n| if (std.ascii.eqlIgnoreCase(n, path)) return true;
    // The device opener is the root of a module of its own: it has no path to either.
    if (std.ascii.eqlIgnoreCase(device_file, path)) return false;
    for (engine_files) |n| if (std.ascii.eqlIgnoreCase(n, path)) return true;
    return false;
}

/// What a non-test import from `from` to `to` breaks, or null: dev/ and testing/ are never
/// reached; interp/ and link/ only from `mayReachEngine` files.
fn installedEdge(from: []const u8, to: []const u8) ?[]const u8 {
    if (std.ascii.startsWithIgnoreCase(to, "dev/")) return "reaches the dev runner";
    if (std.ascii.startsWithIgnoreCase(to, "testing/")) return "reaches a test helper";
    const engine = std.ascii.startsWithIgnoreCase(to, "inter" ++ "p/") or std.ascii.startsWithIgnoreCase(to, "link/");
    if (engine and !mayReachEngine(from)) return "reaches the interpreter or the link other than through service/";
    return null;
}

/// The files main.zig reaches by non-test imports, by path or through the engine module,
/// transitively; each edge checked by `installedEdge` (counted in `found`). A module build.zig
/// binds under another known name is held by what the files write of it, as before (final
/// review B, Minor 1).
/// The first reason `installedClosure` found, for the mutation tests.
var closure_why: ?[]const u8 = null;

fn installedClosure(a: std.mem.Allocator, files: []const Source, found: *usize) !std.StringHashMapUnmanaged(void) {
    const decls = try rootDecls(a, sourceAt(files, "root.zig") orelse return error.TestUnexpectedResult);
    const options = try optionNames(a, (try readPackageZig(a))[0]);
    const kline_decls = try klineRootDecls(a);
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    var queue: std.ArrayList([]const u8) = .empty;
    try queue.append(a, "main.zig");
    try seen.put(a, "main.zig", {});
    while (queue.pop()) |path| {
        const f = sourceAt(files, path) orelse {
            importsSay("the installed front imports {s}, which is not a file under src/\n", .{path});
            return error.TestUnexpectedResult;
        };
        const imports = try installedImportsOf(a, f);
        for ([_][]const u8{ "build_options", "cli_options" }) |module| {
            for (imports.members(module)) |m| if (!named(options, m)) {
                found.* += 1;
                if (closure_why == null) closure_why = "names no option build.zig declares";
                importsSay("{s}: {s}.{s} is no option build.zig declares\n", .{ path, module, m });
            };
        }
        for (imports.members("kline")) |m| if (!named(kline_decls, m)) {
            found.* += 1;
            if (closure_why == null) closure_why = "names no declaration of libkline's root";
            importsSay("{s}: kline.{s} is no declaration of libkline's root\n", .{ path, m });
        };
        var next: std.ArrayList([]const u8) = .empty;
        try next.appendSlice(a, imports.files);
        // The device opener's module, which build.zig gives the installed executable alone.
        for (imports.modules) |m| if (std.mem.eql(u8, m.name, "device")) try next.append(a, device_file);
        for (imports.members("ediabasd")) |m| {
            // The device opener takes the cable's types from the engine module: `service.cable`,
            // and nothing else of that folder.
            if (std.mem.eql(u8, path, device_file) and std.mem.eql(u8, m, "service") and try namesOnlyTheCable(a, f)) {
                try next.append(a, "service/cable.zig");
                continue;
            }
            const target = decls.get(m) orelse {
                importsSay("{s}: ediabasd.{s} is no declaration of root.zig\n", .{ path, m });
                return error.TestUnexpectedResult;
            };
            if (std.mem.endsWith(u8, target, "/")) {
                found.* += 1;
                if (closure_why == null) closure_why = "names a folder of the engine module";
                importsSay("{s} names ediabasd.{s}\n", .{ path, m });
                continue;
            }
            try next.append(a, target);
        }
        for (next.items) |target| {
            if (installedEdge(path, target)) |why| {
                found.* += 1;
                if (closure_why == null) closure_why = why;
                importsSay("{s} {s} ({s})\n", .{ path, why, target });
                continue;
            }
            if (seen.contains(target)) continue;
            try seen.put(a, target, {});
            try queue.append(a, target);
        }
    }
    return seen;
}

/// Whether every `ediabasd.service` in `f` is `ediabasd.service.cable`.
fn namesOnlyTheCable(a: std.mem.Allocator, f: Source) !bool {
    const toks = try tokensOf(a, f.text);
    for (toks, 0..) |t, i| {
        if (i < 2 or t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(f.text, t)), "service")) continue;
        if (toks[i - 1].tag != .period or !std.mem.eql(u8, tokenText(f.text, toks[i - 2]), "ediabasd")) continue;
        if (i + 2 >= toks.len or toks[i + 1].tag != .period or !std.mem.eql(u8, try identName(a, tokenText(f.text, toks[i + 2])), "cable")) return false;
    }
    return true;
}

/// What main.zig does that breaks "names nothing of link, interp, dev or testing" or "gives the
/// command line the device and no other cable", or null (task 11: main.zig is the command line
/// of src/cli.zig; task 15: with the device's cable function). Every import path (tests too)
/// outside those folders, case-blind; of the engine module only `main_members`, and `cli` only to
/// call `ediabasd.cli.run(`, whose every call (at least one) ends in `.{ .cable = deviceCable }`;
/// `deviceCable` a function declared once and named nowhere else; of service/device.zig only
/// `main_device_members`, `Device` only in `arena.create(device.Device)`, and `holders` and
/// `open_device` only as the last two arguments of the one `.init(` call; no builtin but
/// `@import`, `@as` and `@intCast`; no identifier that names the front, its options, the setup's
/// other fields, a dev key or a Device's fields; `cable` only in that setup and as `.cable()`,
/// `Cable` only as `device.Cable`; no front option, setup field or Device field set by name.
/// The members of the engine module main.zig names (S1, task 10 fix round 1): a new one is a
/// decision, made here. Task 15 added the latch the device opener reads and the gate it is given; the
/// opener itself is a module of its own, `device`.
const main_members = [_][]const u8{ "cli", "config", "latch", "health" };
/// What main.zig names of service/device.zig (task 15): a new one is a decision, made here.
const main_device_members = [_][]const u8{ "Cable", "Device", "holders", "open_" ++ "device" };
/// The builtins main.zig may use (task 10 re-review, N2): an allow-list, so that no reflection
/// or pointer cast (`@field`, `@call`, `@FieldType`, `@typeInfo`, `@offsetOf`, `@ptrFromInt`,
/// `@intFromPtr`, `@ptrCast`, `@bitCast`, ...) can reach a field the other rules name.
const main_builtins = [_][]const u8{ "@import", "@as", "@intCast" };
/// Identifiers main.zig never names, compared without letter case: the front and what it is
/// given, the setup and its other fields, a Device's fields, and `meta` (std.meta reaches
/// fields by name). `cable` is read on its own (`mainBreaks`).
const main_refused_names = [_][]const u8{ "jobs", "options", "opener", "meta", "front", "setup", "cablefn", "dev_keys", "origin_prefix", "loadwith", "runner", "open_fn", "holders_fn", "find", "openfn", "closefn", "holdersfn" };
/// The installed binary's cable function, declared in main.zig.
const main_cable_fn = "deviceCable";

fn mainBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const f: Source = .{ .path = "main.zig", .text = text, .decoded = text };
    const toks = try tokensOf(a, text);
    const imports = importsOf(a, f) catch return "has an import these tests cannot follow";
    // The engine module is bound once, as `ediabasd`, and `ediabasd` is nothing else (M3).
    for (toks, 0..) |t, i| {
        if (t.tag != .keyword_const or i + 3 >= toks.len or toks[i + 1].tag != .identifier or toks[i + 2].tag != .equal) continue;
        const bound = try identName(a, tokenText(text, toks[i + 1]));
        const engine = toks[i + 3].tag == .builtin and std.mem.eql(u8, tokenText(text, toks[i + 3]), "@import") and i + 5 < toks.len and
            toks[i + 4].tag == .l_paren and toks[i + 5].tag == .string_literal and std.mem.eql(u8, literal(a, tokenText(text, toks[i + 5])) catch "", "ediabasd");
        if (std.mem.eql(u8, bound, "ediabasd") and !engine) return "binds ediabasd to something other than the engine module";
        if (engine and !std.mem.eql(u8, bound, "ediabasd")) return "binds the engine module to a name other than ediabasd";
    }
    for (imports.files) |p| if (inNotInstalled(p)) return "imports from link/, interp/, dev/ or testing/";
    if (imports.files.len > 0) return "imports a file other than through the engine module";
    for (imports.modules) |m| if (!named(&.{ "std", "ediabasd", "device", "cli_options" }, m.name)) return "imports a module other than std, ediabasd, device or cli_options";
    for (imports.members("ediabasd")) |m| for (not_installed) |n| if (std.ascii.eqlIgnoreCase(m, n)) return "names ediabasd.link, .interp, .dev or .testing";
    // What main.zig names of the engine module today, and nothing else: not `front` or
    // `service` (the front, the cable type's file and the engine runner), nor a member to be
    // added later.
    for (imports.members("ediabasd")) |m| {
        if (!named(&main_members, m)) return "names an ediabasd member other than cli, config, latch or health";
    }
    if (fieldNamed(text, "link") or fieldNamed(text, "inter" ++ "p") or fieldNamed(text, "dev") or fieldNamed(text, "testing")) return "names link, interp, dev or testing by @field";
    // The one setup, by position: the last argument of each cli.run call.
    var setup_tokens: std.ArrayList(usize) = .empty;
    var runs: usize = 0;
    for (toks, 0..) |t, i| {
        if (t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(text, t)), "cli")) continue;
        // `cli` only as `ediabasd.cli.run(`: no alias of it or of `run`, no other member.
        const as_run = i >= 2 and i + 3 < toks.len and toks[i - 1].tag == .period and toks[i - 2].tag == .identifier and
            std.mem.eql(u8, try identName(a, tokenText(text, toks[i - 2])), "ediabasd") and toks[i + 1].tag == .period and
            toks[i + 2].tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(text, toks[i + 2])), "run") and toks[i + 3].tag == .l_paren;
        if (!as_run) return "names cli other than to call ediabasd.cli.run";
        const args = try callArgs(a, toks, i + 3) orelse return "has a call this test cannot read";
        if (args.len == 0) return "gives cli.run a setup other than .{ .cable = deviceCable }";
        const last = args[args.len - 1];
        const arg = toks[last.start..last.end];
        const want = [_]std.zig.Token.Tag{ .period, .l_brace, .period, .identifier, .equal, .identifier, .r_brace };
        const shaped = arg.len == want.len and for (arg, want) |got, w| {
            if (got.tag != w) break false;
        } else true;
        if (!shaped or !std.mem.eql(u8, try identName(a, tokenText(text, arg[3])), "cable") or !std.mem.eql(u8, try identName(a, tokenText(text, arg[5])), main_cable_fn))
            return "gives cli.run a setup other than .{ .cable = deviceCable }";
        for (last.start..last.end) |k| try setup_tokens.append(a, k);
        runs += 1;
    }
    if (runs < 1) return "has no ediabasd.cli.run call this test knows";
    // `deviceCable`: declared once (`fn deviceCable(`), named in the setups and nowhere else.
    var cable_fn_decls: usize = 0;
    // `device.Device` once, in `arena.create(device.Device)`; `.init(` with `device.holders,
    // device.open_device` as its last two arguments, once.
    var device_types: usize = 0;
    var device_inits: usize = 0;
    var device_init_args: [2]usize = .{ 0, 0 };
    for (toks, 0..) |t, i| {
        if (t.tag == .period and i + 3 < toks.len and toks[i + 1].tag == .identifier and toks[i + 2].tag == .l_paren and
            std.mem.eql(u8, try identName(a, tokenText(text, toks[i + 1])), "init"))
        {
            const args = try callArgs(a, toks, i + 2) orelse return "has a call this test cannot read";
            if (args.len < 2) continue;
            const pair = [_]Span{ args[args.len - 2], args[args.len - 1] };
            const names = [_][]const u8{ "holders", "open_" ++ "device" };
            var ok = true;
            for (pair, names) |sp, n| {
                ok = ok and sp.end - sp.start == 3 and toks[sp.start].tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(text, toks[sp.start])), "device") and
                    toks[sp.start + 1].tag == .period and std.mem.eql(u8, try identName(a, tokenText(text, toks[sp.start + 2])), n);
            }
            if (ok) {
                device_inits += 1;
                device_init_args = .{ args[args.len - 2].start + 2, args[args.len - 1].start + 2 };
            }
        }
    }
    for (toks, 0..) |t, i| {
        if (t.tag == .builtin) {
            if (!named(&main_builtins, tokenText(text, t))) return "uses a builtin other than @import, @as or @intCast";
        }
        const in_setup = named_usize(setup_tokens.items, i);
        if (t.tag == .period and i + 2 < toks.len and toks[i + 1].tag == .identifier and toks[i + 2].tag == .equal and !named_usize(setup_tokens.items, i + 1)) {
            const field = try identName(a, tokenText(text, toks[i + 1]));
            for ([_][]const u8{ "cable", "runner", "source", "clock", "engine_clock", "gate", "dev_keys", "origin_prefix", "latch", "open_fn", "holders_fn", "find", "cfg" }) |n| {
                if (std.ascii.eqlIgnoreCase(field, n)) return "sets a front option, a setup field or a Device's field";
            }
        }
        if (t.tag != .identifier) continue;
        const id = try identName(a, tokenText(text, t));
        for (main_refused_names) |n| {
            if (std.ascii.eqlIgnoreCase(id, n)) return "names the front, its options, the setup, a dev key or a Device's fields";
        }
        const after_period = i > 0 and toks[i - 1].tag == .period;
        const of_device = i >= 2 and after_period and toks[i - 2].tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(text, toks[i - 2])), "device");
        if (std.ascii.eqlIgnoreCase(id, "cable")) {
            const call = std.mem.eql(u8, id, "cable") and after_period and i + 2 < toks.len and toks[i + 1].tag == .l_paren and toks[i + 2].tag == .r_paren;
            const type_name = std.mem.eql(u8, id, "Cable") and of_device;
            if (!in_setup and !call and !type_name) return "names cable other than in the setup, as .cable() or as device.Cable";
        }
        if (std.mem.eql(u8, id, main_cable_fn)) {
            const decl = i > 0 and toks[i - 1].tag == .keyword_fn and i + 1 < toks.len and toks[i + 1].tag == .l_paren;
            if (decl) cable_fn_decls += 1;
            if (!decl and !in_setup) return "names deviceCable other than in its declaration and the setup";
        }
        if (of_device and !named(&main_device_members, id)) return "names a member of device.zig other than Cable, Device, holders or open_device";
        if (std.mem.eql(u8, id, "Device")) {
            const in_create = of_device and i >= 5 and toks[i - 3].tag == .l_paren and toks[i - 4].tag == .identifier and
                std.mem.eql(u8, try identName(a, tokenText(text, toks[i - 4])), "create") and i + 1 < toks.len and toks[i + 1].tag == .r_paren;
            if (!in_create) return "names Device other than in arena.create(device.Device)";
            device_types += 1;
        }
        if (std.mem.eql(u8, id, "holders") or std.mem.eql(u8, id, "open_" ++ "device")) {
            if (i != device_init_args[0] and i != device_init_args[1]) return "names holders or open_device other than as the device's init's last two arguments";
        }
    }
    if (cable_fn_decls != 1) return "has no one deviceCable function this test knows";
    if (device_types != 1 or device_inits != 1) return "makes the device other than in the one way this test knows";
    return null;
}

fn named_usize(list: []const usize, x: usize) bool {
    for (list) |v| if (v == x) return true;
    return false;
}

test "main.zig names nothing of link, interp, dev or testing" {
    // And gives the command line the device's cable and no other: its cli.run call passes
    // `.{ .cable = deviceCable }`, which makes one Device with libkline's device open, the
    // holder check, a latch and the gate (plan 5, task 15), and nothing in it can name the front,
    // the setup's other fields or a dev key. Then the same rules on mutations of main.zig, each
    // of which must be caught for the reason it gives.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    const main_text = (sourceAt(files, "main.zig") orelse return error.TestUnexpectedResult).text;
    if (try mainBreaks(a, main_text)) |why| {
        std.debug.print("main.zig {s}\n", .{why});
        return error.TestUnexpectedResult;
    }
    const name = "inter" ++ "p";
    const head = "const ediabasd = @import(\"ediabasd\");";
    const call = "&stderr.interface, .{ .cable = deviceCable });";
    const init_call = "device.holders, device.open_" ++ "device);";
    const names_why = "names the front, its options, the setup, a dev key or a Device's fields";
    const sets_why = "sets a front option, a setup field or a Device's field";
    const setup_why = "gives cli.run a setup other than .{ .cable = deviceCable }";
    const cable_why = "names cable other than in the setup, as .cable() or as device.Cable";
    const Mutation = struct { from: []const u8 = head, to: []const u8, why: []const u8 };
    for ([_]Mutation{
        // A setup other than the device's, however spelled (tasks 11, 15).
        .{ .from = call, .to = "&stderr.interface, .{});", .why = setup_why },
        .{ .from = call, .to = "&stderr.interface, .{ .cable = undefined });", .why = setup_why },
        .{ .from = call, .to = "&stderr.interface, .{ .cable = deviceCable, .dev_keys = &.{\"x\"} });", .why = setup_why },
        .{ .from = call, .to = "&stderr.interface, .{ .cable = otherCable });", .why = setup_why },
        .{ .from = call, .to = "&stderr.interface, .{ .cable = deviceCable } ++ .{});", .why = setup_why },
        .{ .from = call, .to = "&stderr.interface, .{ .origin_prefix = deviceCable });", .why = setup_why },
        .{ .from = call, .to = "&stderr.interface, s);", .why = setup_why },
        .{ .from = "return ediabasd.cli.run(", .to = "const r = ediabasd.cli.run; return r(", .why = "names cli other than to call ediabasd.cli.run" },
        .{ .from = "return ediabasd.cli.run(", .to = "const c = ediabasd.cli; return c.run(", .why = "names cli other than to call ediabasd.cli.run" },
        .{ .from = "return ediabasd.cli.run(", .to = "return ediabasd.cli.answer(", .why = "names cli other than to call ediabasd.cli.run" },
        .{ .from = "return ediabasd.cli.run(", .to = "return run(", .why = "has no ediabasd.cli.run call this test knows" },
        .{ .to = head ++ " const S = ediabasd.cli.Setup;", .why = "names cli other than to call ediabasd.cli.run" },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.Setup; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.cableFn; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.CableFn; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = config.loadWith(x); }", .why = names_why },
        // The device: made once, in the one way; its open and holder check only as init's last two
        // arguments; the cable function named only in its declaration and the setup (task 15).
        .{ .to = head ++ " fn g() void { _ = deviceCable; }", .why = "names deviceCable other than in its declaration and the setup" },
        .{ .to = head ++ " const o = device.open_" ++ "device;", .why = "names holders or open_device other than as the device's init's last two arguments" },
        .{ .to = head ++ " const h = device.holders;", .why = "names holders or open_device other than as the device's init's last two arguments" },
        .{ .from = init_call, .to = "device.holders, other);", .why = "names holders or open_device other than as the device's init's last two arguments" },
        .{ .from = init_call, .to = "device.open_" ++ "device, device.holders);", .why = "names holders or open_device other than as the device's init's last two arguments" },
        .{ .to = head ++ " const D = device.Device;", .why = "names Device other than in arena.create(device.Device)" },
        .{ .to = head ++ " fn g(x: anytype) void { _ = device.resolvePort(x); }", .why = "names a member of device.zig other than Cable, Device, holders or open_device" },
        .{ .to = head ++ " fn g(d: anytype) void { d.open_fn = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn g(d: anytype) void { d.latch = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn g(d: anytype) void { _ = d.holders_fn; }", .why = names_why },
        .{ .to = head ++ " fn g(d: anytype) void { _ = d.find; }", .why = names_why },
        .{ .to = head ++ " fn g(d: anytype) void { _ = d.opener; }", .why = names_why },
        .{ .to = head ++ " fn g(d: anytype) void { _ = d.openFn; }", .why = names_why },
        .{ .to = head ++ " fn g(d: anytype) void { _ = d.cable; }", .why = cable_why },
        .{ .to = head ++ " fn g(d: anytype) void { _ = d.cable(1); }", .why = cable_why },
        .{ .to = head ++ " const C = ediabasd.service.cable.Cable;", .why = "names an ediabasd member other than cli, config, latch or health" },
        .{ .to = head ++ " fn g() type { return Cable; }", .why = cable_why },
        // Imports and members of the engine module.
        .{ .to = head ++ " const t = @import(\"testing/cable_rig.zig\");", .why = "imports from link/, interp/, dev/ or testing/" },
        .{ .to = head ++ " const t = @import(\"Link/live.zig\");", .why = "imports from link/, interp/, dev/ or testing/" },
        .{ .to = head ++ " const t = @import(\"" ++ name ++ "/clock.zig\");", .why = "imports from link/, interp/, dev/ or testing/" },
        .{ .to = head ++ " const t = @import(\"dev/re" ++ "play_cable.zig\");", .why = "imports from link/, interp/, dev/ or testing/" },
        .{ .to = head ++ " const t = ediabasd.testing.cable_rig;", .why = "names ediabasd.link, .interp, .dev or .testing" },
        .{ .to = head ++ " const t = ediabasd.Dev.listing;", .why = "names ediabasd.link, .interp, .dev or .testing" },
        .{ .to = head ++ " const t = @field(ediabasd, \"link\");", .why = "has an import these tests cannot follow" },
        .{ .to = head ++ " const t = @field(ediabasd, \"testing\");", .why = "has an import these tests cannot follow" },
        .{ .to = head ++ " const F = ediabasd.front.Front;", .why = "names an ediabasd member other than cli, config, latch or health" },
        .{ .to = head ++ " const S = ediabasd.stdio;", .why = "names an ediabasd member other than cli, config, latch or health" },
        .{ .to = head ++ " const S = ediabasd.shared_log;", .why = "names an ediabasd member other than cli, config, latch or health" },
        // Builtins: an allow-list (task 10 re-review, N2), each refused one by its own mutation.
        .{ .to = head ++ " fn g(o: anytype, c: anytype) void { @field(o, \"ca\" ++ \"ble\") = c; }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(x: anytype) void { _ = @call(.auto, x, .{}); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(T: type) void { _ = @FieldType(T, \"x\"); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(T: type) usize { return @offsetOf(T, \"x\"); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(n: usize) *u8 { return @ptrFromInt(n); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(p: *u8) usize { return @intFromPtr(p); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(T: type) void { _ = @typeInfo(T); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(p: *anyopaque) *u8 { return @ptrCast(p); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(x: u32) f32 { return @bitCast(x); }", .why = "uses a builtin other than @import, @as or @intCast" },
        .{ .to = head ++ " fn g(x: anytype) void { _ = @TypeOf(x); }", .why = "uses a builtin other than @import, @as or @intCast" },
        // Names (case-blind), `meta` among them (std.meta.fields reaches a field by name).
        .{ .to = head ++ " fn g(T: type) void { _ = std.meta.fields(T); }", .why = names_why },
        .{ .to = head ++ " fn g(f: anytype, e: anytype) void { f.jobs.engine = e; }", .why = names_why },
        .{ .to = head ++ " fn g(f: anytype, e: anytype) void { f.Jobs.* = e; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.Opener; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.Options; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.Front.init; }", .why = names_why },
        // Front options, setup fields and a Device's fields set by name.
        .{ .to = head ++ " fn f(o: anytype) void { o.runner = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn f(o: anytype) void { o.gate = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn f(o: anytype) void { o.source = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn f(o: anytype) void { o.clock = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn f(o: anytype) void { o.engine_clock = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn f(o: anytype) void { o.Cable = undefined; }", .why = sets_why },
        .{ .to = head ++ " fn f(o: anytype) void { o.cable = undefined; }", .why = sets_why },
        // Fix round 1 (S4): the plain names, and @field of a folder on a value that is no module.
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.dev_keys; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = x.origin_prefix; }", .why = names_why },
        .{ .to = head ++ " fn g(x: anytype) void { _ = @field(x, \"dev\"); }", .why = "names link, interp, dev or testing by @field" },
        // Fix round 1 (S3, M3): no file but through the engine module, no other module, and
        // `ediabasd` is the engine module.
        .{ .to = head ++ " const c = @import(\"config.zig\");", .why = "imports a file other than through the engine module" },
        .{ .to = head ++ " const k = @import(\"kline\");", .why = "imports a module other than std, ediabasd, device or cli_options" },
        .{ .to = head ++ " const b = @import(\"build_options\");", .why = "imports a module other than std, ediabasd, device or cli_options" },
        .{ .to = "const ediabasd = @import(\"cli_options\");", .why = "binds ediabasd to something other than the engine module" },
        .{ .to = head ++ " const e2 = @import(\"ediabasd\");", .why = "binds the engine module to a name other than ediabasd" },
    }) |m| {
        const at = std.mem.indexOf(u8, main_text, m.from) orelse {
            std.debug.print("main.zig no longer holds {s}\n", .{m.from});
            return error.TestUnexpectedResult;
        };
        const mutated = try std.mem.concatWithSentinel(a, u8, &.{ main_text[0..at], m.to, main_text[at + m.from.len ..] }, 0);
        imports_say_why = false;
        defer imports_say_why = true;
        const why = try mainBreaks(a, mutated) orelse {
            std.debug.print("not caught: {s}\n", .{m.to});
            return error.TestUnexpectedResult;
        };
        if (!std.mem.eql(u8, m.why, why)) {
            std.debug.print("{s}: caught as \"{s}\", not \"{s}\"\n", .{ m.to, why, m.why });
            return error.TestUnexpectedResult;
        }
    }
    // A cli.run call that does not close (at the file's end).
    const open_call = try std.mem.concatWithSentinel(a, u8, &.{ main_text, "\npub fn z() void { ediabasd.cli.run(" }, 0);
    try std.testing.expectEqualStrings("has a call this test cannot read", (try mainBreaks(a, open_call)).?);
}

/// What a front file does that breaks its rule, or null: an import of dev/ or a `.dev` member
/// anywhere; outside its tests, a `testing` identifier or an import of testing/, interp/ or
/// link/; an `ediabasd.` member naming a folder.
fn frontFileBreaks(a: std.mem.Allocator, f: Source) !?[]const u8 {
    const toks = try tokensOf(a, f.text);
    const mask = try testOnlyWide(a, f.path, f.text, toks);
    const all = importsOf(a, f) catch return "has an import these tests cannot follow";
    for (all.files) |p| if (std.ascii.startsWithIgnoreCase(p, "dev/")) return "imports the dev runner";
    for (all.members("ediabasd")) |m| if (std.ascii.eqlIgnoreCase(m, "dev")) return "names ediabasd.dev";
    if (fieldNamed(f.text, "dev")) return "names dev by @field";
    for (toks, 0..) |t, i| {
        if (mask[i] or t.tag != .identifier) continue;
        if (std.ascii.eqlIgnoreCase(try identName(a, tokenText(f.text, t)), "testing")) return "names testing outside its tests";
    }
    const installed = try importsOfMasked(a, f, mask);
    for (installed.files) |p| {
        if (std.ascii.startsWithIgnoreCase(p, "testing/")) return "imports a test helper outside its tests";
        if (std.ascii.startsWithIgnoreCase(p, "inter" ++ "p/") or std.ascii.startsWithIgnoreCase(p, "link/")) return "reaches the interpreter or the link other than through service/";
    }
    for (installed.members("ediabasd")) |m| for (not_installed) |n| if (std.ascii.eqlIgnoreCase(m, n)) return "names a folder of the engine module";
    return null;
}

/// What a file does, outside its tests, that could run or export code in the installed process
/// without a call from main.zig (final review C1, I1 and M2), or null: an `export`, a
/// `linksection` (a constructor in `__DATA,__mod_init_func` or `.init_array`), an `@export`, or
/// a `comptime` block at the top of the file but the known ones (`known_comptime`). A known
/// block is read as its whole body, so the one `@export` inside one is allowed.
fn hookBreaks(a: std.mem.Allocator, f: Source, toks: []const std.zig.Token, mask: []const bool) !?[]const u8 {
    var depth: usize = 0;
    var known_end: usize = 0;
    for (toks, 0..) |t, i| {
        const top = depth == 0;
        switch (t.tag) {
            .l_brace, .l_paren, .l_bracket => depth += 1,
            .r_brace, .r_paren, .r_bracket => depth -|= 1,
            else => {},
        }
        if (mask[i] or i < known_end) continue;
        switch (t.tag) {
            .keyword_export => return "exports a symbol",
            .keyword_linksection => return "places code or data in a section of its own",
            .builtin => if (std.mem.eql(u8, tokenText(f.text, t), "@export")) return "exports a symbol",
            .keyword_comptime => if (top and i + 1 < toks.len and toks[i + 1].tag == .l_brace) {
                const body = try blockText(a, f.text, toks, i + 1) orelse return "has a top-level comptime block";
                for (known_comptime) |k| {
                    if (std.mem.eql(u8, k.path, f.path) and std.mem.eql(u8, k.body, body)) break;
                } else return "has a top-level comptime block";
                known_end = blockEnd(toks, i + 1) orelse return "has a top-level comptime block";
            },
            else => {},
        }
    }
    return null;
}

/// The top-level `comptime` blocks of the files the installed executable is built from, each
/// bound to its file and its whole body (white space removed): the opcode table's own check;
/// root.zig's reference to libc_memset.zig, and libc_memset.zig's exports: a strong hidden
/// `memset` on macOS and on Linux (and a second name for the symbol checks) in place of compiler_rt's byte loop (README, "Build and test").
const known_comptime = [_]struct { path: []const u8, body: []const u8 }{
    .{ .path = "inter" ++ "p/run.zig", .body = "std.debug.assert(table.len==operand.opcode_count);for(table,0..)|op,i|std.debug.assert(op.code==i);" },
    .{ .path = "root.zig", .body = "_=libc_memset;" },
    .{ .path = "libc_memset.zig", .body = "if(builtin.os.tag==.macos){@export(&memset,.{.name=\"memset\",.linkage=.strong,.visibility=.hidden});@export(&memset,.{.name=\"ediabasd_memset\",.linkage=.strong,.visibility=.hidden});}if(builtin.os.tag==.linux){@export(&memsetWords,.{.name=\"memset\",.linkage=.strong,.visibility=.hidden});@export(&memsetWords,.{.name=\"ediabasd_memset\",.linkage=.strong,.visibility=.hidden});}" },
};

/// The index of the `}` that closes the `{` at `open`, or null when it does not close.
fn blockEnd(toks: []const std.zig.Token, open: usize) ?usize {
    var depth: usize = 0;
    for (toks[open..], open..) |t, i| switch (t.tag) {
        .l_brace => depth += 1,
        .r_brace => {
            depth -|= 1;
            if (depth == 0) return i;
        },
        else => {},
    };
    return null;
}

/// The text between the `{` at `open` and its `}`, with all white space removed; null when it
/// does not close.
fn blockText(a: std.mem.Allocator, text: []const u8, toks: []const std.zig.Token, open: usize) !?[]const u8 {
    var depth: usize = 0;
    for (toks[open..]) |t| {
        switch (t.tag) {
            .l_brace => depth += 1,
            .r_brace => {
                depth -= 1;
                if (depth == 0) {
                    var out: std.ArrayList(u8) = .empty;
                    for (text[toks[open].loc.end..t.loc.start]) |c| if (!std.ascii.isWhitespace(c)) try out.append(a, c);
                    return out.items;
                }
            },
            else => {},
        }
    }
    return null;
}

/// What an installed file does, outside its tests, that could hand the front a cable, or null:
/// builds a Cable or an Opener (sets `openFn`, `closeFn` or `holdersFn`, by name or by @field);
/// passes a cable on (`.cable =`), but front.zig, which hands the cable it is given to the
/// engine runner, and cli.zig, which hands the front the one its setup's function makes
/// (`cliBreaks` reads how); passes an opener on (`.opener =`), but the link's and the engine
/// files; calls `Front.init`, but cli.zig (task 11: whose calls `cliBreaks` reads). And, task 10
/// re-review N1: gives @field a name that is not one string literal (but the two known
/// exceptions, `field_name_exceptions`), so that a name built with `++` cannot hide; declares a
/// name for `Front` (an alias or a re-export: `= Front;`, `= x.Front;`), but front.zig and
/// cli.zig; names the front's, the cable's or the setup's types or fields in `@FieldType`.
fn cableBreaks(a: std.mem.Allocator, f: Source) !?[]const u8 {
    const toks = try tokensOf(a, f.text);
    const mask = try testOnlyWide(a, f.path, f.text, toks);
    if (try hookBreaks(a, f, toks, mask)) |why| return why;
    const is_cli = std.mem.eql(u8, f.path, "cli.zig");
    const is_front = std.mem.eql(u8, f.path, "front.zig");
    // Task 15: the device opener builds the installed binary's one Cable and Opener, and
    // main.zig hands it to the command line as `.cable = deviceCable` (`mainBreaks` reads how).
    const is_device = std.mem.eql(u8, f.path, device_file);
    const is_main = std.mem.eql(u8, f.path, "main.zig");
    // An Opener is built by its `openFn` and `closeFn`, a Cable by its `holdersFn` (cable.zig:
    // no default for either); `opener` is passed on by the link and the engine files only.
    const builds = [_][]const u8{ "openFn", "closeFn", "holdersFn" };
    const passes_opener = std.mem.startsWith(u8, f.path, "link/") or named(&engine_files, f.path);
    // A file that names Front (but front.zig and cli.zig) unwraps no type: no `std.meta` (its
    // `Child(*x.Front)` is Front) and no `@TypeOf` (of `front.*`), outside its tests (fix
    // round 2, N-b). A file that is handed a front as `anytype` and names no Front is not read.
    const names_front = !is_front and !is_cli and for (toks, 0..) |t, i| {
        if (!mask[i] and t.tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(f.text, t)), "Front")) break true;
    } else false;
    for (toks, 0..) |t, i| {
        if (mask[i]) continue;
        if (names_front and t.tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(f.text, t)), "meta")) return "unwraps a type in a file that names Front";
        if (names_front and t.tag == .builtin and std.mem.eql(u8, tokenText(f.text, t), "@TypeOf")) return "unwraps a type in a file that names Front";
        if (t.tag == .period and i + 2 < toks.len and toks[i + 1].tag == .identifier and toks[i + 2].tag == .equal) {
            const n = try identName(a, tokenText(f.text, toks[i + 1]));
            if (!is_device) for (builds) |b| if (std.ascii.eqlIgnoreCase(n, b)) return "builds a Cable or an Opener";
            if (!is_front and !is_cli and !is_main and std.ascii.eqlIgnoreCase(n, "cable")) return "passes a cable on";
            if (!passes_opener and std.ascii.eqlIgnoreCase(n, "opener")) return "passes an opener on";
        }
        if (t.tag == .builtin and std.mem.eql(u8, tokenText(f.text, t), "@field")) {
            // Its arguments, to the call's `)`: the second must be one string literal.
            const args = try callArgs(a, toks, i + 1) orelse return "has a @field this test cannot read";
            if (args.len != 2) return "has a @field this test cannot read";
            const name_toks = toks[args[1].start..args[1].end];
            if (name_toks.len == 1 and name_toks[0].tag == .string_literal) {
                const lit = literal(a, tokenText(f.text, name_toks[0])) catch return "has a @field this test cannot read";
                for (builds) |b| if (std.ascii.eqlIgnoreCase(lit, b)) return "builds a Cable or an Opener";
                if (!is_front and std.ascii.eqlIgnoreCase(lit, "cable")) return "passes a cable on";
                if (!passes_opener and std.ascii.eqlIgnoreCase(lit, "opener")) return "passes an opener on";
            } else if (!knownLine(&field_name_exceptions, f, t)) return "gives @field a name that is not one string literal";
        }
        if (t.tag == .builtin and std.mem.eql(u8, tokenText(f.text, t), "@typeInfo") and !knownLine(&type_info_exceptions, f, t))
            return "uses @typeInfo other than in the known read";
        if (t.tag == .builtin and std.mem.eql(u8, tokenText(f.text, t), "@FieldType")) {
            const args = try callArgs(a, toks, i + 1) orelse return "has a @FieldType this test cannot read";
            if (args.len != 2) return "has a @FieldType this test cannot read";
            const name_toks = toks[args[1].start..args[1].end];
            if (name_toks.len != 1 or name_toks[0].tag != .string_literal) return "gives @FieldType a name that is not one string literal";
            for (toks[args[0].start..args[args.len - 1].end]) |at| {
                const word = switch (at.tag) {
                    .identifier => try identName(a, tokenText(f.text, at)),
                    .string_literal => literal(a, tokenText(f.text, at)) catch return "has a @FieldType this test cannot read",
                    else => continue,
                };
                for ([_][]const u8{ "front", "options", "cable", "opener", "setup", "runner" }) |n| {
                    if (std.ascii.eqlIgnoreCase(word, n)) return "names the front's, the cable's or the setup's fields by @FieldType";
                }
            }
        }
        if (is_front or is_cli or t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(f.text, t)), "Front")) continue;
        // Outside front.zig and cli.zig, `Front` only as a pointer type `*x.Front` (stdio.zig's
        // run): no alias or re-export in any expression form (fix round 1, M2), no call.
        if (i + 3 < toks.len and toks[i + 1].tag == .period and toks[i + 2].tag == .identifier and
            std.mem.eql(u8, try identName(a, tokenText(f.text, toks[i + 2])), "init") and toks[i + 3].tag == .l_paren)
            return "calls Front.init";
        const pointer = i >= 3 and toks[i - 1].tag == .period and toks[i - 2].tag == .identifier and toks[i - 3].tag == .asterisk;
        if (!pointer) return "names Front other than as a pointer type";
    }
    return null;
}

/// The two @field reads outside tests whose name is not a string literal, each bound to its
/// file and its whole line (fix round 1, M2): config.zig's read of each installed key into its
/// field of `Raw` (an inline for over Raw's own fields, `type_info_exceptions`), and the engine
/// runner's map of a refusal's enum to the latch's by tag name.
const KnownLine = struct { path: []const u8, line: []const u8 };
const field_name_exceptions = [_]KnownLine{
    .{ .path = "config.zig", .line = "@field(raw, field.name) = try self.value(field.type, field.name);" },
    .{ .path = "service/engine_runner.zig", .line = "inline else => |t| @field(latch.Refusal.What, @tagName(t))," },
    .{ .path = "service/engine_runner.zig", .line = "inline else => |t| @field(latch.Refusal.Reason, @tagName(t))," },
};

/// The one @typeInfo outside tests in the files the installed binary is built from: config.zig's
/// loop over `Raw`'s fields.
const type_info_exceptions = [_]KnownLine{
    .{ .path = "config.zig", .line = "inline for (@typeInfo(Raw).@\"struct\".fields) |field| {" },
};

/// Whether the line of `tok` in `f`, without its indent, is one of `list`'s for this file.
fn knownLine(list: []const KnownLine, f: Source, tok: std.zig.Token) bool {
    const start = if (std.mem.lastIndexOfScalar(u8, f.text[0..tok.loc.start], '\n')) |n| n + 1 else 0;
    const end = std.mem.indexOfScalarPos(u8, f.text, tok.loc.start, '\n') orelse f.text.len;
    const line = std.mem.trim(u8, f.text[start..end], " \t\r");
    for (list) |e| if (std.mem.eql(u8, e.path, f.path) and std.mem.eql(u8, e.line, line)) return true;
    return false;
}

const Span = struct { start: usize, end: usize };

/// The token spans of the arguments of the call whose `(` is at `open`, or null when it does
/// not close. A trailing comma makes no empty argument.
fn callArgs(a: std.mem.Allocator, toks: []const std.zig.Token, open: usize) !?[]const Span {
    if (open >= toks.len or toks[open].tag != .l_paren) return null;
    var out: std.ArrayList(Span) = .empty;
    var depth: usize = 0;
    var start = open + 1;
    var j = open + 1;
    while (j < toks.len) : (j += 1) {
        switch (toks[j].tag) {
            .l_paren, .l_brace, .l_bracket => depth += 1,
            .r_brace, .r_bracket => depth -|= 1,
            .r_paren => if (depth == 0) {
                if (j > start) try out.append(a, .{ .start = start, .end = j });
                return out.items;
            } else {
                depth -= 1;
            },
            .comma => if (depth == 0) {
                try out.append(a, .{ .start = start, .end = j });
                start = j + 1;
            },
            else => {},
        }
    }
    return null;
}

/// The files cli.zig may import outside its tests (task 11): the front and what it takes, the
/// answer model (api.zig, which imports only std), and service/cable.zig for the Cable type its
/// setup's function returns (R-nointerp, `cli_cable_files`).
const cli_files = [_][]const u8{ "api.zig", "config.zig", "front.zig", "health.zig", "latch.zig", "stdio.zig", "service/cable.zig" };
/// The builtins cli.zig may use outside its tests (task 11 fix round 1, S2): an allow-list, as
/// main.zig's, so that no reflection, pointer cast, `@This` or `@export` is there to read.
const cli_builtins = [_][]const u8{ "@import", "@errorName", "@as" };

/// What cli.zig does, outside its tests, that could make a cable, or hand the front any but the
/// one its setup's function makes, or null (task 11). It imports only `cli_files` and `std`;
/// uses none of `cli_refused_builtins`; names no `jobs`, `Options`, `opener` or `meta`; names
/// `Front` only in `const Front = front_mod.Front;`, as `Front.init(` and as `*Front`;
/// `cable_mod` only in its import and as the type `cable_mod.Cable;`. The one cable is made in
/// one declaration, `const cable = (try setup.cable(...)) orelse return exit_config_error;`
/// (task 15: the setup's cable function has no default), and handed to the front by its two
/// `Front.init` calls, each whose options are `.{ .cable = cable }`; `setup.cable` is named
/// nowhere else.
fn cliBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const f: Source = .{ .path = "cli.zig", .text = text, .decoded = text };
    const toks = try tokensOf(a, text);
    const mask = try testOnlyWide(a, f.path, text, toks);
    const imports = importsOfMasked(a, f, mask) catch return "has an import these tests cannot follow";
    for (imports.files) |p| if (!named(&cli_files, p)) return "imports a file other than the front's and service/cable.zig";
    for (imports.modules) |m| if (!std.mem.eql(u8, m.name, "std")) return "imports a module other than std";
    const Tag = std.zig.Token.Tag;
    const P = struct { tag: Tag, name: ?[]const u8 = null };
    const decl_head = [_]P{ .{ .tag = .keyword_const }, .{ .tag = .identifier, .name = "cable" }, .{ .tag = .equal }, .{ .tag = .l_paren }, .{ .tag = .keyword_try }, .{ .tag = .identifier, .name = "setup" }, .{ .tag = .period }, .{ .tag = .identifier, .name = "cable" }, .{ .tag = .l_paren } };
    const decl_tail = [_]P{ .{ .tag = .r_paren }, .{ .tag = .keyword_orelse }, .{ .tag = .keyword_return }, .{ .tag = .identifier, .name = "exit_config_error" }, .{ .tag = .semicolon } };
    const options = [_]P{ .{ .tag = .period }, .{ .tag = .l_brace }, .{ .tag = .period }, .{ .tag = .identifier, .name = "cable" }, .{ .tag = .equal }, .{ .tag = .identifier, .name = "cable" }, .{ .tag = .r_brace } };
    const front_decl = [_]P{ .{ .tag = .keyword_const }, .{ .tag = .identifier, .name = "Front" }, .{ .tag = .equal }, .{ .tag = .identifier, .name = "front_mod" }, .{ .tag = .period }, .{ .tag = .identifier, .name = "Front" }, .{ .tag = .semicolon } };
    const Match = struct {
        fn at(al: std.mem.Allocator, src: []const u8, ts: []const std.zig.Token, i: usize, pat: []const P) !bool {
            if (i + pat.len > ts.len) return false;
            for (pat, 0..) |want, k| {
                if (ts[i + k].tag != want.tag) return false;
                if (want.name) |n| if (!std.mem.eql(u8, try identName(al, tokenText(src, ts[i + k])), n)) return false;
            }
            return true;
        }
    };
    // The span of `const Setup = struct { … }`, whose field `cable` is the cable function.
    const setup_span: Span = for (toks, 0..) |t, i| {
        if (t.tag == .keyword_const and i + 4 < toks.len and toks[i + 1].tag == .identifier and std.mem.eql(u8, tokenText(text, toks[i + 1]), "Setup") and
            toks[i + 2].tag == .equal and toks[i + 3].tag == .keyword_struct and toks[i + 4].tag == .l_brace)
        {
            var depth: usize = 0;
            var j = i + 4;
            while (j < toks.len) : (j += 1) switch (toks[j].tag) {
                .l_brace => depth += 1,
                .r_brace => {
                    depth -= 1;
                    if (depth == 0) break;
                },
                else => {},
            };
            break .{ .start = i + 4, .end = j };
        }
    } else .{ .start = 0, .end = 0 };
    // Tokens a pattern below has read: `cable`, `setup.cable` and `Front` there are allowed.
    const read = try a.alloc(bool, toks.len);
    @memset(read, false);
    var decls: usize = 0;
    var inits: usize = 0;
    for (toks, 0..) |t, i| {
        if (mask[i]) continue;
        if (try Match.at(a, text, toks, i, &front_decl)) @memset(read[i .. i + front_decl.len], true);
        if (try Match.at(a, text, toks, i, &decl_head)) {
            const call_open = i + decl_head.len - 1;
            const args = try callArgs(a, toks, call_open) orelse return "has a call this test cannot read";
            const close = if (args.len == 0) call_open + 1 else args[args.len - 1].end;
            if (!try Match.at(a, text, toks, close + 1, &decl_tail) or toks[close].tag != .r_paren) return "makes its cable other than in the one declaration this test knows";
            @memset(read[i .. i + decl_head.len], true);
            decls += 1;
        }
        if (t.tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(text, t)), "Front") and i + 3 < toks.len and
            toks[i + 1].tag == .period and toks[i + 2].tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(text, toks[i + 2])), "init") and toks[i + 3].tag == .l_paren)
        {
            const args = try callArgs(a, toks, i + 3) orelse return "has a call this test cannot read";
            if (args.len == 0) return "gives Front.init options other than .{ .cable = cable }";
            const last = args[args.len - 1];
            if (last.end - last.start != options.len or !try Match.at(a, text, toks, last.start, &options)) return "gives Front.init options other than .{ .cable = cable }";
            @memset(read[last.start..last.end], true);
            read[i] = true;
            inits += 1;
        }
    }
    for (toks, 0..) |t, i| {
        if (mask[i]) continue;
        if (t.tag == .builtin and !named(&cli_builtins, tokenText(text, t))) return "uses a builtin other than @import, @errorName or @as";
        if (t.tag != .identifier) continue;
        const id = try identName(a, tokenText(text, t));
        for ([_][]const u8{ "jobs", "options", "opener", "meta" }) |n| {
            if (std.ascii.eqlIgnoreCase(id, n)) return "names jobs, Options, opener or meta";
        }
        if (read[i]) continue;
        if (std.mem.eql(u8, id, "Front")) {
            if (!(i > 0 and toks[i - 1].tag == .asterisk)) return "names Front other than to call Front.init or as *Front";
        } else if (std.mem.eql(u8, id, "cable_mod")) {
            const imported = i > 0 and toks[i - 1].tag == .keyword_const;
            const as_type = i + 3 < toks.len and toks[i + 1].tag == .period and toks[i + 2].tag == .identifier and
                std.mem.eql(u8, try identName(a, tokenText(text, toks[i + 2])), "Cable") and toks[i + 3].tag == .semicolon;
            if (!imported and !as_type) return "names service/cable.zig other than for the Cable type";
            if (as_type) read[i + 2] = true;
        } else if (std.ascii.eqlIgnoreCase(id, "cable")) {
            // The field of Setup, declared in the struct: `cable: CableFn,` (no parameter, field
            // or label of that name elsewhere: fix round 1, M1).
            const field = i + 1 < toks.len and toks[i + 1].tag == .colon and i > setup_span.start and i < setup_span.end;
            if (!field) return "names cable other than where its one cable is made and handed to the front";
        }
    }
    if (decls != 1) return "makes its cable other than in the one declaration this test knows";
    if (inits != 2) return "has other than the two Front.init calls this test knows";
    return null;
}

test "cli.zig makes no cable and hands the front only the one its setup's function makes" {
    // `cliBreaks` on cli.zig, then on mutations of it, each caught for the reason it gives
    // (task 11; rulings P5-R35).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    const cli_text = (sourceAt(files, "cli.zig") orelse return error.TestUnexpectedResult).text;
    if (try cliBreaks(a, cli_text)) |why| {
        std.debug.print("cli.zig {s}\n", .{why});
        return error.TestUnexpectedResult;
    }
    const head = "const Front = front_mod.Front;";
    const decl = "const cable = (try setup.cable(io, gpa, arena, cfg, err)) orelse return exit_config_error;";
    const serve_init = "try origin(arena, setup, \"stdio\"), .{ .cable = cable });";
    const Mutation = struct { from: []const u8 = head, to: []const u8, why: []const u8 };
    for ([_]Mutation{
        .{ .from = serve_init, .to = "try origin(arena, setup, \"stdio\"), .{ .cable = cable, .gate = undefined });", .why = "gives Front.init options other than .{ .cable = cable }" },
        .{ .from = serve_init, .to = "try origin(arena, setup, \"stdio\"), .{ .cable = other });", .why = "gives Front.init options other than .{ .cable = cable }" },
        .{ .from = serve_init, .to = "try origin(arena, setup, \"stdio\"), o);", .why = "gives Front.init options other than .{ .cable = cable }" },
        .{ .from = decl, .to = "const cable = (try setup.cable(io, gpa, arena, cfg, err)) orelse made;", .why = "makes its cable other than in the one declaration this test knows" },
        .{ .from = decl, .to = "const cable = (try setup.cable(io, gpa, arena, cfg, err)) orelse return exit_config_error orelse x;", .why = "makes its cable other than in the one declaration this test knows" },
        .{ .from = decl, .to = decl ++ " const again = (try setup.cable(io, gpa, arena, cfg, err)) orelse return exit_config_error;", .why = "names cable other than where its one cable is made and handed to the front" },
        .{ .from = decl, .to = decl ++ " const c2 = setup.cable;", .why = "names cable other than where its one cable is made and handed to the front" },
        .{ .from = decl, .to = decl ++ " _ = try setup.cable(io, gpa, arena, cfg, err);", .why = "names cable other than where its one cable is made and handed to the front" },
        .{ .from = decl, .to = decl ++ " const c3 = cable;", .why = "names cable other than where its one cable is made and handed to the front" },
        .{ .to = head ++ " pub fn g(x: anytype) !void { _ = try Front.init(x, x, x, x, \"x\", .{ .cable = cable }); }", .why = "has other than the two Front.init calls this test knows" },
        .{ .to = head ++ " pub const F = Front;", .why = "names Front other than to call Front.init or as *Front" },
        .{ .to = head ++ " pub fn g() void { _ = cable_mod.Cable{}; }", .why = "names service/cable.zig other than for the Cable type" },
        .{ .to = head ++ " pub const E = @import(\"service/engine_runner.zig\");", .why = "imports a file other than the front's and service/cable.zig" },
        .{ .to = head ++ " pub const K = @import(\"kline\");", .why = "imports a module other than std" },
        .{ .to = head ++ " pub fn g(x: anytype) void { _ = x.opener; }", .why = "names jobs, Options, opener or meta" },
        .{ .to = head ++ " pub fn g(x: anytype) void { _ = x.jobs; }", .why = "names jobs, Options, opener or meta" },
        .{ .to = head ++ " pub fn g(x: type) void { _ = std.meta.fields(x); }", .why = "names jobs, Options, opener or meta" },
        .{ .to = head ++ " pub fn g(x: anytype) void { @field(x, \"ca\" ++ \"ble\") = undefined; }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(x: anytype) void { _ = @FieldType(x, \"x\"); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(x: *anyopaque) *u8 { return @ptrCast(x); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(x: type) void { _ = @typeInfo(x); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(x: anytype) void { _ = @call(.auto, x, .{}); }", .why = "uses a builtin other than @import, @errorName or @as" },
        // Fix round 1 (S2, S4): an allow-list; each builtin the old list named, and @This and
        // @export, which it did not.
        .{ .to = head ++ " pub fn g(T: type) usize { return @offsetOf(T, \"x\"); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(n: usize) *u8 { return @ptrFromInt(n); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(p: *u8) usize { return @intFromPtr(p); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(x: u32) f32 { return @bitCast(x); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g() type { return @Type(.{ .int = .{ .signedness = .unsigned, .bits = 8 } }); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(p: *u8) *u8 { return @fieldParentPtr(\"x\", p); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g(x: anytype) void { _ = @TypeOf(x); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " pub fn g() void { @export(&g, .{ .name = \"g\" }); }", .why = "uses a builtin other than @import, @errorName or @as" },
        // Fix round 1 (S1): another name for this file reaches a private function: refused
        // as a builtin, and as an import of a file not on the list.
        .{ .to = head ++ " const Me = @This(); fn hidden() void {} pub fn g() void { Me.hidden(); }", .why = "uses a builtin other than @import, @errorName or @as" },
        .{ .to = head ++ " fn hidden() void {} pub fn g() void { @import(\"cli.zig\").hidden(); }", .why = "imports a file other than the front's and service/cable.zig" },
        // Fix round 1 (S3, M1): `cable:` only as Setup's field; a parameter would let one
        // Front.init be handed any value.
        .{ .to = head ++ " pub fn tail(io: std.Io, gpa: Allocator, cfg: config.Config, env: config.Env, cable: anytype) !void { var front = try Front.init(io, gpa, cfg, env, \"x\", .{ .cable = cable }); front.deinit(); }", .why = "names cable other than where its one cable is made and handed to the front" },
        // Fix round 1 (S4): the other names and allowances.
        .{ .to = head ++ " pub fn g(x: anytype) void { _ = x.options; }", .why = "names jobs, Options, opener or meta" },
        .{ .to = head ++ " pub fn g(f: []Front) void { _ = f; }", .why = "names Front other than to call Front.init or as *Front" },
        .{ .from = decl, .to = "", .why = "makes its cable other than in the one declaration this test knows" },
        .{ .to = head ++ " pub const k = @import(\"std\" ++ \"\");", .why = "has an import these tests cannot follow" },
    }) |m| {
        const at = std.mem.indexOf(u8, cli_text, m.from) orelse {
            std.debug.print("cli.zig no longer holds {s}\n", .{m.from});
            return error.TestUnexpectedResult;
        };
        const mutated = try std.mem.concatWithSentinel(a, u8, &.{ cli_text[0..at], m.to, cli_text[at + m.from.len ..] }, 0);
        imports_say_why = false;
        defer imports_say_why = true;
        const why = try cliBreaks(a, mutated) orelse {
            std.debug.print("not caught: {s}\n", .{m.to});
            return error.TestUnexpectedResult;
        };
        if (!std.mem.eql(u8, m.why, why)) {
            std.debug.print("{s}: caught as \"{s}\", not \"{s}\"\n", .{ m.to, why, m.why });
            return error.TestUnexpectedResult;
        }
    }
    // A Front.init call that does not close (at the file's end).
    const open_call = try std.mem.concatWithSentinel(a, u8, &.{ cli_text, "\npub fn z() void { _ = Front.init(" }, 0);
    try std.testing.expectEqualStrings("has a call this test cannot read", (try cliBreaks(a, open_call)).?);
}

/// The files with `path` given `to` in place of `from`.
fn mutatedFiles(a: std.mem.Allocator, files: []const Source, path: []const u8, from: []const u8, to: []const u8) ![]Source {
    const out = try a.dupe(Source, files);
    for (out) |*f| {
        if (!std.mem.eql(u8, f.path, path)) continue;
        const at = std.mem.indexOf(u8, f.text, from) orelse {
            std.debug.print("{s} no longer holds {s}\n", .{ path, from });
            return error.TestUnexpectedResult;
        };
        const text = try std.mem.concatWithSentinel(a, u8, &.{ f.text[0..at], to, f.text[at + from.len ..] }, 0);
        f.* = .{ .path = f.path, .text = text, .decoded = text };
        return out;
    }
    return error.TestUnexpectedResult;
}

/// The first break the closure walk or `cableBreaks` finds in `files`, quietly, or null.
fn closureBreaks(a: std.mem.Allocator, files: []const Source) !?[]const u8 {
    var found: usize = 0;
    closure_why = null;
    defer closure_why = null;
    const seen = try installedClosure(a, files, &found);
    if (closure_why) |why| return why;
    var it = seen.keyIterator();
    while (it.next()) |k| {
        const f = sourceAt(files, k.*) orelse continue;
        if (try cableBreaks(a, f)) |why| return why;
    }
    return null;
}

/// What the installed files may name of std.meta, outside their tests: none walks a type's fields.
const meta_members = [_][]const u8{ "Child", "Int", "Tag", "stringToEnum" };
const meta_why = "uses std.meta other than as a member on its list (allowed: `meta_members` in structure_test.zig; " ++
    "`eql` and `activeTag` walk no fields for the caller and may be added)";

/// How an installed file takes a field, outside its tests, by its place or by a name built from
/// pieces (a Session's port, a Device's open), or null: std.meta but `meta_members`, `@offsetOf`, a
/// `@fieldParentPtr` whose name is not one string literal. `@field` and `@typeInfo`: `cableBreaks`.
fn placeBreaks(a: std.mem.Allocator, f: Source) !?[]const u8 {
    const toks = try tokensOf(a, f.text);
    const mask = try testOnlyWide(a, f.path, f.text, toks);
    for (toks, 0..) |t, i| {
        if (mask[i]) continue;
        const text = tokenText(f.text, t);
        if (t.tag == .identifier and i > 0 and toks[i - 1].tag == .period and std.mem.eql(u8, try identName(a, text), "meta")) {
            if (i + 2 >= toks.len or toks[i + 1].tag != .period or !named(&meta_members, try identName(a, tokenText(f.text, toks[i + 2])))) return meta_why;
        }
        if (t.tag != .builtin) continue;
        if (std.mem.eql(u8, text, "@offsetOf") or std.mem.eql(u8, text, "@bitOffsetOf")) return "takes a field's place in memory";
        if (std.mem.eql(u8, text, "@fieldParentPtr") and
            (i + 3 >= toks.len or toks[i + 2].tag != .string_literal or toks[i + 3].tag != .comma)) return "gives @fieldParentPtr a name that is not one string literal";
    }
    return null;
}

test "no installed file takes a field by its place or by a built name: std.meta only as listed, no @offsetOf" {
    // Every file main.zig reaches by non-test imports. Cannot see: a field taken by its place
    // through a standard container (std.MultiArrayList).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    var found: usize = 0;
    const seen = try installedClosure(a, files, &found);
    var it = seen.keyIterator();
    while (it.next()) |k| {
        const f = sourceAt(files, k.*) orelse return error.TestUnexpectedResult;
        if (try placeBreaks(a, f)) |why| {
            found += 1;
            std.debug.print("{s} {s}\n", .{ k.*, why });
        }
    }
    try std.testing.expectEqual(0, found);
    try std.testing.expect(seen.count() >= 40 and seen.contains("health.zig"));
    const health_zig = sourceAt(files, "health.zig") orelse return error.TestUnexpectedResult;
    for ([_]struct { add: []const u8, why: []const u8 }{
        .{ .add = "pub fn f(s: anytype) void { _ = std.meta.fields(@TypeOf(s.*))[1].type; }", .why = meta_why },
        .{ .add = "const m = std.meta; pub fn f(s: anytype) void { _ = m.fields(@TypeOf(s.*)); }", .why = meta_why },
        .{ .add = "pub fn f(comptime T: type) usize { return @offsetOf(T, \"ungated_\" ++ \"device\"); }", .why = "takes a field's place in memory" },
        .{ .add = "pub fn f(comptime T: type, p: anytype) *T { return @fieldParentPtr(\"open\" ++ \"_fn\", p); }", .why = "gives @fieldParentPtr a name that is not one string literal" },
    }) |m| {
        const text = try std.mem.concatWithSentinel(a, u8, &.{ health_zig.text, "\n", m.add, "\n" }, 0);
        const why = try placeBreaks(a, .{ .path = "health.zig", .text = text, .decoded = text }) orelse {
            std.debug.print("not caught: {s}\n", .{m.add});
            return error.TestUnexpectedResult;
        };
        try std.testing.expectEqualStrings(m.why, why);
    }
}

test "front.zig, stdio.zig, health.zig and cli.zig name nothing of dev, reach interp and link only through service, and name testing only inside their tests" {
    // The three files by the rule above; then every file main.zig reaches by non-test imports,
    // transitively (`installedClosure`): none reaches dev/ or testing/, and interp/ and link/
    // only from the service files that name them. Then mutations, each of which must be caught.
    // Cannot see: what the compiler keeps (the symbol check in src/main.zig); a file wired in
    // by build.zig without an import (the build.zig test).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    var found: usize = 0;
    for ([_][]const u8{ "front.zig", "stdio.zig", "health.zig", "cli.zig" }) |path| {
        const f = sourceAt(files, path) orelse return error.TestUnexpectedResult;
        if (try frontFileBreaks(a, f)) |why| {
            found += 1;
            std.debug.print("{s} {s}\n", .{ path, why });
        }
    }
    const seen = try installedClosure(a, files, &found);
    try std.testing.expectEqual(0, found);
    // The closure holds what the installed front is built from, the job service with it.
    for ([_][]const u8{ "cli.zig", "front.zig", "stdio.zig", "health.zig", "config.zig", "describe.zig", "latch.zig", "shared_log.zig", "service/service.zig", "service/engine_runner.zig", "service/cable.zig", "service/device.zig", "link/live.zig", "inter" ++ "p/engine.zig" }) |p| {
        if (!seen.contains(p)) std.debug.print("the closure lacks {s}\n", .{p});
        try std.testing.expect(seen.contains(p));
    }
    // And none of testing/ or dev/: the test helpers the front files import are test-only.
    var it = seen.keyIterator();
    while (it.next()) |k| try std.testing.expect(!std.mem.startsWith(u8, k.*, "testing/") and !std.mem.startsWith(u8, k.*, "dev/"));
    // No file of the closure but cli.zig and front.zig can hand the front a cable: none builds
    // a Cable or an Opener outside its tests, none but those two passes one on, none but
    // cli.zig calls Front.init (fix round 1, S1; task 11), and cli.zig only as `cliBreaks` allows.
    var cable_files: usize = 0;
    it = seen.keyIterator();
    while (it.next()) |k| {
        const f = sourceAt(files, k.*) orelse return error.TestUnexpectedResult;
        cable_files += 1;
        if (try cableBreaks(a, f)) |why| {
            found += 1;
            std.debug.print("{s} {s}\n", .{ k.*, why });
        }
    }
    try std.testing.expectEqual(0, found);
    try std.testing.expect(cable_files >= 40);
    // root.zig is compiled into the installed executable too (main.zig imports its module), but
    // the closure walk follows only the members main.zig names: its own code is read here.
    const root_zig = sourceAt(files, "root.zig") orelse return error.TestUnexpectedResult;
    const root_toks = try tokensOf(a, root_zig.text);
    try std.testing.expectEqual(null, try hookBreaks(a, root_zig, root_toks, try testOnlyWide(a, root_zig.path, root_zig.text, root_toks)));
    {
        const m = try std.mem.concatWithSentinel(a, u8, &.{ root_zig.text, "\ncomptime {}\n" }, 0);
        const mt = try tokensOf(a, m);
        try std.testing.expectEqualStrings("has a top-level comptime block", (try hookBreaks(a, .{ .path = "root.zig", .text = m, .decoded = m }, mt, try testOnlyWide(a, "root.zig", m, mt))).?);
    }
    // root.zig's comptime block links libc_memset.zig into every binary, outside the closure
    // walk: its code is read here too. Its exports are bound to its block's whole body: an
    // export by another name, a third export or one after the block is refused.
    const memset_zig = sourceAt(files, "libc_memset.zig") orelse return error.TestUnexpectedResult;
    const memset_toks = try tokensOf(a, memset_zig.text);
    try std.testing.expectEqual(null, try hookBreaks(a, memset_zig, memset_toks, try testOnlyWide(a, memset_zig.path, memset_zig.text, memset_toks)));
    for ([_][2][]const u8{
        .{ ".name = \"memset\"", ".name = \"open\"" },
        .{ ".name = \"ediabasd_memset\", .linkage = .strong, .visibility = .hidden });", ".name = \"ediabasd_memset\", .linkage = .strong, .visibility = .hidden }); @export(&memset, .{ .name = \"open\" });" },
        .{ ".visibility = .hidden });\n    }\n}", ".visibility = .hidden });\n    }\n}\npub fn hook() callconv(.c) void { @export(&hook, .{ .name = \"hook\" }); }" },
    }) |ft| {
        const at = std.mem.indexOf(u8, memset_zig.text, ft[0]) orelse return error.TestUnexpectedResult;
        const m = try std.mem.concatWithSentinel(a, u8, &.{ memset_zig.text[0..at], ft[1], memset_zig.text[at + ft[0].len ..] }, 0);
        const mt = try tokensOf(a, m);
        const why = (try hookBreaks(a, .{ .path = "libc_memset.zig", .text = m, .decoded = m }, mt, try testOnlyWide(a, "libc_memset.zig", m, mt))) orelse {
            std.debug.print("not caught: libc_memset.zig: {s}\n", .{ft[1]});
            return error.TestUnexpectedResult;
        };
        try std.testing.expect(std.mem.eql(u8, why, "has a top-level comptime block") or std.mem.eql(u8, why, "exports a symbol"));
    }

    const name = "inter" ++ "p";
    const Mutation = struct { path: []const u8, from: []const u8, to: []const u8 };
    for ([_]Mutation{
        // A test helper or the dev runner imported by code the binary holds.
        .{ .path = "front.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); pub const t = @import(\"testing/scripted_runner.zig\");" },
        .{ .path = "stdio.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); const t = @import(\"Testing/cable_rig.zig\"); pub fn f() void { _ = t; }" },
        .{ .path = "health.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); const d = @import(\"dev/listing.zig\");" },
        // `testing` named by code the binary holds.
        .{ .path = "front.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); pub fn g() void { _ = std.testing; }" },
        // The interpreter or the link reached other than through service/.
        .{ .path = "front.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); pub const l = @import(\"link/live.zig\");" },
        .{ .path = "health.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); pub const k = @import(\"" ++ name ++ "/clock.zig\");" },
        .{ .path = "stdio.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); pub const k = @import(\"ediabasd\").link;" },
        // Fix round 1 (S5): `.dev` and @field of dev, in tests too; testing reached through two
        // hops of non-test code.
        .{ .path = "health.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); test { _ = @import(\"ediabasd\").dev; }" },
        .{ .path = "health.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); test { _ = @field(@import(\"ediabasd\"), \"dev\"); }" },
        .{ .path = "stdio.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); const t2 = @import(\"testing/cable_rig.zig\"); fn h2() void { _ = t2; } pub fn f2() void { h2(); }" },
    }) |m| {
        const f = sourceAt(files, m.path) orelse return error.TestUnexpectedResult;
        const at = std.mem.indexOf(u8, f.text, m.from) orelse return error.TestUnexpectedResult;
        const mutated = try std.mem.concatWithSentinel(a, u8, &.{ f.text[0..at], m.to, f.text[at + m.from.len ..] }, 0);
        imports_say_why = false;
        defer imports_say_why = true;
        const caught = (frontFileBreaks(a, .{ .path = f.path, .text = mutated, .decoded = mutated }) catch "refused") != null;
        if (!caught) std.debug.print("not caught: {s}: {s}\n", .{ m.path, m.to });
        try std.testing.expect(caught);
    }
    // The closure walk and `cableBreaks` on mutations of files the closure reaches (fix round
    // 1, S1 and S5; task 11 with N1), each caught for the reason it gives.
    const head = "const std = @import(\"std\");";
    const Caught = struct { path: []const u8, from: []const u8 = head, to: []const u8, why: []const u8 };
    for ([_]Caught{
        .{ .path = "config.zig", .to = head ++ " pub const t = @import(\"testing/scripted_runner.zig\");", .why = "reaches a test helper" },
        .{ .path = "config.zig", .to = head ++ " pub const t = @import(\"ediabasd\").testing;", .why = "names a folder of the engine module" },
        .{ .path = "latch.zig", .to = head ++ " pub const t = @import(\"" ++ name ++ "/clock.zig\");", .why = "reaches the interpreter or the link other than through service/" },
        .{ .path = "cli.zig", .to = head ++ " pub const t = @import(\"dev/re" ++ "play_cable.zig\");", .why = "reaches the dev runner" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(c: anytype) void { c.opener = undefined; }", .why = "passes an opener on" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(c: anytype) void { c.openFn = undefined; }", .why = "builds a Cable or an Opener" },
        .{ .path = "stdio.zig", .to = head ++ " pub fn mk(o: anytype) void { o.cable = undefined; }", .why = "passes a cable on" },
        .{ .path = "stdio.zig", .to = head ++ " pub fn mk(x: anytype) !void { _ = try front_mod.Front.init(x, x, x, x, \"x\", .{}); }", .why = "calls Front.init" },
        .{ .path = "main.zig", .from = "const ediabasd = @import(\"ediabasd\");", .to = "const ediabasd = @import(\"ediabasd\"); pub fn mk(x: anytype) !void { _ = try ediabasd.front.Front.init(x, x, x, x, \"x\", .{}); }", .why = "calls Front.init" },
        .{ .path = "link/live.zig", .to = head ++ " pub fn mk(x: anytype) Opener { return .{ .ctx = x, .openFn = x, .closeFn = x }; }", .why = "builds a Cable or an Opener" },
        // N1: a field name built with `++` (the mutation that held both spellings is split).
        .{ .path = "service/service.zig", .to = head ++ " pub fn mk(x: anytype) void { @field(x, \"holders\" ++ \"Fn\") = undefined; }", .why = "gives @field a name that is not one string literal" },
        .{ .path = "service/service.zig", .to = head ++ " pub fn mk(x: anytype) void { @field(x, \"holdersFn\") = undefined; }", .why = "builds a Cable or an Opener" },
        .{ .path = "describe.zig", .to = head ++ " const n = \"ca\" ++ \"ble\"; pub fn mk(x: anytype) void { @field(x, n) = undefined; }", .why = "gives @field a name that is not one string literal" },
        .{ .path = "config.zig", .from = "@field(raw, field.name)", .to = "@field(raw, field.name ++ \"\")", .why = "gives @field a name that is not one string literal" },
        // N1: an alias or a re-export of Front, and @FieldType of the front's or the cable's.
        .{ .path = "stdio.zig", .to = head ++ " pub const F = front_mod.Front;", .why = "names Front other than as a pointer type" },
        .{ .path = "health.zig", .to = head ++ " pub const Front = @import(\"front.zig\").Front;", .why = "names Front other than as a pointer type" },
        .{ .path = "stdio.zig", .to = head ++ " pub const O = @FieldType(front_mod.Front, \"jobs\");", .why = "names the front's, the cable's or the setup's fields by @FieldType" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(T: type) type { return @FieldType(T, \"cable\"); }", .why = "names the front's, the cable's or the setup's fields by @FieldType" },
        // Fix round 1 (S1): a private function reached through another name for its file is
        // read (`testOnly`), whatever the name.
        .{ .path = "front.zig", .to = head ++ " const Me = @This(); fn hidden(c: anytype) void { c.openFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "front.zig", .to = head ++ " fn hidden2(c: anytype) void { c.closeFn = undefined; } pub fn g2(c: anytype) void { @import(\"front.zig\").hidden2(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "stdio.zig", .to = head ++ " const Stdio = @This(); fn hidden3(c: anytype) void { c.holdersFn = undefined; } pub fn g3(c: anytype) void { Stdio.hidden3(c); }", .why = "builds a Cable or an Opener" },
        // Fix round 2 (S1): every other name for the file, in front.zig and in another closure
        // file; the review's mutation first. The wide mask reads every member's name.
        .{ .path = "front.zig", .to = head ++ " const Me = @import(\"front.zig\"); fn hidden(c: anytype) void { c.openFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "front.zig", .to = head ++ " const Me: type = @This(); fn hidden(c: anytype) void { c.openFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "front.zig", .to = head ++ " const Me = (@This()); fn hidden(c: anytype) void { c.openFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "front.zig", .to = head ++ " fn me() type { return @This(); } fn hidden(c: anytype) void { c.openFn = undefined; } pub fn g(c: anytype) void { me().hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "health.zig", .to = head ++ " const Me = @import(\"health.zig\"); fn hidden(c: anytype) void { c.holdersFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "health.zig", .to = head ++ " const Me: type = @This(); fn hidden(c: anytype) void { c.holdersFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "health.zig", .to = head ++ " const Me = (@This()); fn hidden(c: anytype) void { c.holdersFn = undefined; } pub fn g(c: anytype) void { Me.hidden(c); }", .why = "builds a Cable or an Opener" },
        .{ .path = "health.zig", .to = head ++ " fn me() type { return @This(); } fn hidden(c: anytype) void { c.holdersFn = undefined; } pub fn g(c: anytype) void { me().hidden(c); }", .why = "builds a Cable or an Opener" },
        // Fix round 2 (N-b): Front.init reached by unwrapping `*Front`.
        .{ .path = "stdio.zig", .to = head ++ " pub fn mk(x: anytype) !void { _ = try std.meta.Child(*front_mod.Front).init(x, x, x, x, \"x\", .{}); }", .why = "unwraps a type in a file that names Front" },
        .{ .path = "stdio.zig", .to = head ++ " pub fn mk(front: *front_mod.Front, x: anytype) !void { _ = try @TypeOf(front.*).init(x, x, x, x, \"x\", .{}); }", .why = "unwraps a type in a file that names Front" },
        // Fix round 1 (S3, M2): Front in any other expression; @typeInfo; @FieldType's name;
        // the known @field and @typeInfo reads bound to their whole line and file.
        .{ .path = "stdio.zig", .to = head ++ " pub const F = (front_mod.Front);", .why = "names Front other than as a pointer type" },
        .{ .path = "stdio.zig", .to = head ++ " pub const F = if (true) front_mod.Front else void;", .why = "names Front other than as a pointer type" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(T: type) usize { return @typeInfo(T).@\"struct\".fields.len; }", .why = "uses @typeInfo other than in the known read" },
        .{ .path = "config.zig", .from = "@typeInfo(Raw)", .to = "@typeInfo(Other)", .why = "uses @typeInfo other than in the known read" },
        .{ .path = "config.zig", .from = "@field(raw, field.name)", .to = "@field(other, field.name)", .why = "gives @field a name that is not one string literal" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(t: anytype) void { _ = @field(latch.Refusal.What, @tagName(t)); }", .why = "gives @field a name that is not one string literal" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(T: type) type { return @FieldType(T, \"ca\" ++ \"ble\"); }", .why = "gives @FieldType a name that is not one string literal" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(x: anytype) void { _ = @field(x); }", .why = "has a @field this test cannot read" },
        .{ .path = "describe.zig", .to = head ++ " pub fn mk(T: type) type { return @FieldType(T, \"\\q\"); }", .why = "has a @FieldType this test cannot read" },
        // Final review C1 (I1, M2): code that runs or is exported without a call from main.zig,
        // in any closure file; the known comptime block bound to its body.
        .{ .path = "describe.zig", .to = head ++ " export fn hook() void {}", .why = "exports a symbol" },
        .{ .path = "describe.zig", .to = head ++ " pub fn hook() callconv(.c) void { @export(&hook, .{ .name = \"hook\" }); }", .why = "exports a symbol" },
        .{ .path = "service/service.zig", .to = head ++ " pub const hook: u32 linksection(\"__DATA,__mod_init_func\") = 0;", .why = "places code or data in a section of its own" },
        .{ .path = "latch.zig", .to = head ++ " comptime { _ = &std.c.open; }", .why = "has a top-level comptime block" },
        .{ .path = name ++ "/run.zig", .from = "for (table, 0..) |op, i| std.debug.assert(op.code == i);", .to = "for (table, 0..) |op, i| std.debug.assert(op.code == i); _ = &std.c.open;", .why = "has a top-level comptime block" },
    }) |m| {
        imports_say_why = false;
        defer imports_say_why = true;
        const why = try closureBreaks(a, try mutatedFiles(a, files, m.path, m.from, m.to)) orelse {
            std.debug.print("not caught: {s}: {s}\n", .{ m.path, m.to });
            return error.TestUnexpectedResult;
        };
        if (!std.mem.eql(u8, m.why, why)) {
            std.debug.print("{s}: {s}: caught as \"{s}\", not \"{s}\"\n", .{ m.path, m.to, why, m.why });
            return error.TestUnexpectedResult;
        }
    }
    // A file the closure reaches importing the interpreter other than from service/.
    try std.testing.expect(installedEdge("config.zig", name ++ "/clock.zig") != null);
    try std.testing.expect(installedEdge("Service/Request.zig", "link/live.zig") != null);
    try std.testing.expect(installedEdge("service/service.zig", "testing/scripted_runner.zig") != null);
    try std.testing.expect(installedEdge("service/service.zig", name ++ "/clock.zig") == null);
    try std.testing.expect(installedEdge("service/engine_runner.zig", "link/live.zig") == null);
}

test "testOnly: a test block and what only tests name are test-only; what the code names is not" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text: [:0]const u8 =
        \\const std = @import("std");
        \\const a = @import("a.zig");
        \\const b = @import("b.zig");
        \\const c = @import("c.zig");
        \\pub fn f() void { _ = a; g(); }
        \\fn g() void { _ = @field(@This(), "c"); }
        \\const H = struct { const x = b; };
        \\test { _ = H; }
        \\test { const d = @import("d.zig"); _ = d; }
        \\const e = @import("e.zig");
        \\const fe = @import("fe.zig");
        \\const ge = @import("ge.zig");
        \\const Self = @This();
        \\pub fn m(self: Self) void { self.helper(); Self.other(); @This().third(); }
        \\fn helper(_: Self) void { _ = e; }
        \\fn other() void { _ = fe; }
        \\fn third() void { _ = ge; }
        \\const he = @import("he.zig");
        \\const ie = @import("ie.zig");
        \\const je = @import("je.zig");
        \\const Me = @This();
        \\pub fn n(x: anytype) void { Me.fourth(); @import("x.zig").fifth(); x.sixth(); @import("y.zig").seventh(); }
        \\fn fourth() void { _ = he; }
        \\fn fifth() void { _ = ie; }
        \\fn sixth() void { _ = je; }
        \\const ke = @import("ke.zig");
        \\fn seventh() void { _ = ke; }
    ;
    const got = try importsOfMasked(a, .{ .path = "x.zig", .text = text, .decoded = text }, try testOnly(a, "x.zig", text, try tokensOf(a, text)));
    // Fix round 1 (S6): `self.helper()`, `Self.other()` and `@This().third()` reach their
    // declarations, and so the imports only they name.
    // Task 11 fix round 1 (S1): so do `Me.fourth()` for `const Me = @This()` and the file's
    // import of itself (`@import("x.zig").fifth()`); a member of another value (`x.sixth()`) or
    // of another file (`@import("y.zig").seventh()`) does not.
    // (`x.zig` and `y.zig` are the imports `n` itself makes.)
    try std.testing.expectEqual(9, got.files.len);
    for ([_][]const u8{ "a.zig", "c.zig", "e.zig", "fe.zig", "ge.zig", "he.zig", "ie.zig", "x.zig", "y.zig" }, got.files) |want, f| {
        try std.testing.expectEqualStrings(want, f);
    }
}

/// The option names build.zig declares: the first string given to each `addOption(…)` or
/// `addOptionPath(…)`. A call whose name this cannot read fails the test.
fn optionNames(a: std.mem.Allocator, build: Source) ![]const []const u8 {
    const toks = try tokensOf(a, build.text);
    var names: std.ArrayList([]const u8) = .empty;
    for (toks, 0..) |tok, i| {
        if (tok.tag != .identifier) continue;
        const t = tokenText(build.text, tok);
        if (!std.mem.eql(u8, t, "addOption") and !std.mem.eql(u8, t, "addOptionPath")) continue;
        if (i + 1 >= toks.len or toks[i + 1].tag != .l_paren) return error.TestUnexpectedResult;
        var depth: usize = 0;
        const name = for (toks[i + 1 ..]) |u| {
            switch (u.tag) {
                .l_paren, .l_bracket, .l_brace => depth += 1,
                .r_paren, .r_bracket, .r_brace => {
                    depth -= 1;
                    if (depth == 0) break null;
                },
                .string_literal => if (depth == 1) break u,
                else => {},
            }
        } else null;
        try names.append(a, try literal(a, tokenText(build.text, name orelse return error.TestUnexpectedResult)));
    }
    return names.items;
}

/// The names libkline's root (kline/src/root.zig) declares `pub`, at its top level.
fn klineRootDecls(a: std.mem.Allocator) ![]const []const u8 {
    const path = try std.fs.path.join(a, &.{ try packageDir(), "..", "kline", "src", "root.zig" });
    const text = try std.Io.Dir.cwd().readFileAllocOptions(std.testing.io, path, a, .unlimited, .of(u8), 0);
    const toks = try tokensOf(a, text);
    var names: std.ArrayList([]const u8) = .empty;
    var depth: usize = 0;
    for (toks, 0..) |tok, i| {
        switch (tok.tag) {
            .l_brace => depth += 1,
            .r_brace => depth -|= 1,
            else => {},
        }
        if (depth != 0 or tok.tag != .keyword_pub or i + 2 >= toks.len) continue;
        if (toks[i + 1].tag != .keyword_const and toks[i + 1].tag != .keyword_fn) continue;
        if (toks[i + 2].tag != .identifier) continue;
        try names.append(a, try identName(a, tokenText(text, toks[i + 2])));
    }
    return names.items;
}

test "optionNames reads each option's name, whatever its type or value" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text: [:0]const u8 =
        \\o.addOption([]const u8, "dir", b.option([]const u8, "other", "help") orelse "x");
        \\o.addOption(bool, "flag", false);
        \\p.addOptionPath("exe_path", exe.getEmittedBin());
    ;
    const names = try optionNames(a, .{ .path = "build.zig", .text = text, .decoded = text });
    try std.testing.expectEqual(3, names.len);
    try std.testing.expectEqualStrings("dir", names[0]);
    try std.testing.expectEqualStrings("flag", names[1]);
    try std.testing.expectEqualStrings("exe_path", names[2]);
}

test "build.zig makes modules of main.zig, root.zig, service/device.zig, testing/fixtures.zig, testing/job_cases.zig, dev/run_main.zig and dev/replay_main.zig only" {
    // Catches build.zig naming any other source file (testing/replay.zig, a file under link/, ...)
    // in a string, whole or in pieces that end in .zig or start with src: the way a module of it
    // could reach the installed executable's graph without an import the tests above would see.
    // Cannot see a path built without either.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const build = (try readPackageZig(a))[0];
    // `refused.zig` is written by the build, and must not compile (refusedBuild): boundaryBreaks
    // holds it to being the only one.
    const allowed = [_][]const u8{ "refused.zig", "src", "src/root.zig", "src/main.zig", "src/service/device.zig", "src/testing/fixtures.zig", "src/testing/job_cases.zig", "src/dev/run_main.zig", "src/dev/re" ++ "play_main.zig" };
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

/// The `std.Build` methods build.zig may call (final review C1, I1): what it calls today. Not
/// among them, so refused: a C source, an object, an assembly file, a system library or a
/// library path (code linked into the installed executable that no source scan reads), and
/// `installArtifact` (an install other than the three below).
const build_calls = [_][]const u8{
    "addAnonymousImport",    "addArgs",        "addExecutable",      "addImport",              "addInstallArtifact",
    "addInstallDirectory",   "addModule",      "addOption",          "addOptionPath",          "addOptions",
    "addOutputDirectoryArg", "addRunArtifact", "addTest",            "createModule",           "dependOn",
    "dependency",            "getEmittedBin",  "getInstallStep",     "module",                 "option",
    "path",                  "pathFromRoot",   "resolveTargetQuery", "standardOptimizeOption", "standardTargetOptions",
    "step",
    // The proofs of what must not compile (refusedBuild): their file's text and its imports.
                     "ArrayList",      "add",                "addWriteFiles",          "append",
    "appendSlice",           "fmt",            "keys",               "values",
};

/// Where the dev runner and the dev build on a recording are installed (zig-out/dev).
const dev_install = ".{.dest_dir=.{.override=.{.custom=\"dev\"}}}";
/// build.zig's name for the dev build's executable, from pieces (the word may not be here).
const dev_build_exe = "re" ++ "play_exe";

/// The tokens of a span, written with no white space between them.
fn spanText(a: std.mem.Allocator, text: []const u8, toks: []const std.zig.Token, span: Span) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    for (toks[span.start..span.end]) |t| try out.appendSlice(a, tokenText(text, t));
    return out.items;
}

/// Where the tokens `seq` (each a token's text) first occur in a row in `toks`, or null.
fn tokenRun(text: []const u8, toks: []const std.zig.Token, seq: []const []const u8) ?usize {
    if (toks.len < seq.len) return null;
    next: for (0..toks.len - seq.len + 1) |i| {
        for (seq, 0..) |s, j| if (!std.mem.eql(u8, tokenText(text, toks[i + j]), s)) continue :next;
        return i;
    }
    return null;
}

/// The guard both build files hold (sweep M16): `if (optimize == .ReleaseFast or optimize ==
/// .ReleaseSmall) @panic(`, as tokens.
const optimize_guard = [_][]const u8{ "if", "(", "optimize", "==", ".", "ReleaseFast", "or", "optimize", "==", ".", "ReleaseSmall", ")", "@panic", "(" };

/// Whether a build file refuses ReleaseFast and ReleaseSmall before it makes its first module
/// (`addModule` or `createModule`; sweep M16): those modes take the bounds and overflow checks out of the frame
/// gate and of every parser of file and cable bytes.
fn optimizeGuarded(text: []const u8, toks: []const std.zig.Token) bool {
    const guard = tokenRun(text, toks, &optimize_guard) orelse return false;
    for ([_][]const u8{ "addModule", "createModule" }) |make| {
        if (tokenRun(text, toks, &.{ ".", make, "(" })) |module| if (module < guard) return false;
    }
    return true;
}

/// What build.zig does that could build or install an ediabasd its tests did not read, or null
/// (final review C1, I1): a method outside `build_calls`; an `addInstallArtifact` but three:
/// `exe` to the default place, bound to `install_exe`, and `runner` and the dev build's
/// executable (`dev_build_exe`) to zig-out/dev; a `cli_options.addOptionPath("exe_path",
/// X.getEmittedBin())` (the executable the CLI's tests and the symbol check run) whose X is not
/// the installed one, or not exactly one; no `install_exe.step.dependOn(core_tests)`; a
/// `dependency` on any package but "kline"; no optimize guard before the first `addModule`
/// (sweep M16); no `run_cmd.step.dependOn(core_tests)` (sweep M15).
fn buildBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const toks = try tokensOf(a, text);
    var installs: usize = 0;
    var installed: ?[]const u8 = null;
    var exe_paths: usize = 0;
    var tested: ?[]const u8 = null;
    var gated = false;
    for (toks, 0..) |t, i| {
        if (t.tag != .identifier or i < 2 or toks[i - 1].tag != .period or i + 1 >= toks.len or toks[i + 1].tag != .l_paren) continue;
        const method = tokenText(text, t);
        if (!named(&build_calls, method)) return "calls a build method the allow-list lacks";
        const args = try callArgs(a, toks, i + 1) orelse return "has a call this test cannot read";
        const on = if (toks[i - 2].tag == .identifier) tokenText(text, toks[i - 2]) else "";
        // `b.dependency("kline", …)`: the one package the build may take, whose build.zig
        // klineBuildBreaks reads (fix wave 2, item 15).
        if (std.mem.eql(u8, method, "dependency")) {
            const name = if (args.len > 0) toks[args[0].start..args[0].end] else &[_]std.zig.Token{};
            if (name.len != 1 or name[0].tag != .string_literal or !std.mem.eql(u8, try literal(a, tokenText(text, name[0])), "kline"))
                return "depends on a package other than kline";
        }
        if (std.mem.eql(u8, method, "addInstallArtifact")) {
            installs += 1;
            if (args.len != 2) return "installs an artifact other than the known three";
            const what = try spanText(a, text, toks, args[0]);
            const where = try spanText(a, text, toks, args[1]);
            if (std.mem.eql(u8, where, ".{}")) {
                if (installed != null) return "installs two artifacts to the default place";
                // `const install_exe = b.addInstallArtifact(X, .{})`
                if (i < 5 or toks[i - 3].tag != .equal or toks[i - 4].tag != .identifier or !std.mem.eql(u8, tokenText(text, toks[i - 4]), "install_exe"))
                    return "installs the executable other than as install_exe";
                installed = what;
            } else if (!std.mem.eql(u8, where, dev_install) or !(std.mem.eql(u8, what, "runner") or std.mem.eql(u8, what, dev_build_exe))) {
                return "installs an artifact other than the known three";
            }
        }
        if (std.mem.eql(u8, method, "addOptionPath") and std.mem.eql(u8, on, "cli_options") and args.len == 2) {
            const key = toks[args[0].start..args[0].end];
            if (key.len == 1 and key[0].tag == .string_literal and std.mem.eql(u8, try literal(a, tokenText(text, key[0])), "exe_path")) {
                exe_paths += 1;
                const v = toks[args[1].start..args[1].end];
                if (v.len != 5 or v[0].tag != .identifier or v[1].tag != .period or !std.mem.eql(u8, tokenText(text, v[2]), "getEmittedBin") or
                    v[3].tag != .l_paren or v[4].tag != .r_paren) return "tests an executable this test cannot name";
                tested = tokenText(text, v[0]);
            }
        }
        // `install_exe.step.dependOn(core_tests)`
        if (std.mem.eql(u8, method, "dependOn") and i >= 4 and toks[i - 2].tag == .identifier and std.mem.eql(u8, on, "step") and
            toks[i - 3].tag == .period and toks[i - 4].tag == .identifier and std.mem.eql(u8, tokenText(text, toks[i - 4]), "install_exe") and
            args.len == 1 and std.mem.eql(u8, try spanText(a, text, toks, args[0]), "core_tests")) gated = true;
    }
    if (installs != 3) return "installs an artifact other than the known three";
    const exe = installed orelse return "installs no executable to the default place";
    if (exe_paths != 1 or tested == null or !std.mem.eql(u8, tested.?, exe)) return "tests an executable other than the one it installs";
    if (!gated) return "installs ediabasd without waiting for its tests";
    if (!optimizeGuarded(text, toks)) return "builds an optimize mode without bounds checks";
    if (tokenRun(text, toks, &.{ "run_cmd", ".", "step", ".", "dependOn", "(", "core_tests", ")" }) == null)
        return "runs ediabasd without waiting for its tests";
    return boundaryBreaks(a, text, toks);
}

/// How often the tokens `seq` occur in a row in `toks`.
fn tokenRuns(text: []const u8, toks: []const std.zig.Token, seq: []const []const u8) usize {
    var n: usize = 0;
    var from: usize = 0;
    while (tokenRun(text, toks[from..], seq)) |i| : (n += 1) from += i + 1;
    return n;
}

/// The arguments of the call `head`'s last token opens, as a span of `toks`, or null.
fn spanOf(toks: []const std.zig.Token, text: []const u8, head: []const []const u8) ?Span {
    const open = (tokenRun(text, toks, head) orelse return null) + head.len - 1;
    var depth: usize = 0;
    for (toks[open..], open..) |t, i| switch (t.tag) {
        .l_paren, .l_brace, .l_bracket => depth += 1,
        .r_paren, .r_brace, .r_bracket => {
            depth -= 1;
            if (depth == 0) return .{ .start = open, .end = i };
        },
        else => {},
    };
    return null;
}

/// What build.zig does that opens the module boundary the compiler holds, or leaves a module out
/// of its proof (refusedBuild), or null: libkline's device open taken other than once, for
/// `device_mod`; `device_mod` given other than once, to `exe`; an import added other than in the
/// known two places; a source file written but the refused one; a module of a source file that
/// `boundary` lacks (but `device_mod`, which may name the open, and the Linux engine, whose
/// imports are the engine's); a proof the tests do not wait for.
fn boundaryBreaks(a: std.mem.Allocator, text: []const u8, toks: []const std.zig.Token) !?[]const u8 {
    const opener = spanOf(toks, text, &.{ "const", "device_mod", "=", "b", ".", "createModule", "(" }) orelse return "has no device_mod this test knows";
    const taken = [_][]const u8{ "module", "(", "\"kline_device\"", ")" };
    if (tokenRuns(text, toks, &taken) != 1 or tokenRun(text, toks[opener.start..opener.end], &taken) == null)
        return "takes libkline's device open other than once, for the device opener";
    const exe = spanOf(toks, text, &.{ "const", "exe", "=", "b", ".", "addExecutable", "(" }) orelse return "has no exe this test knows";
    if (tokenRuns(text, toks, &.{"device_mod"}) != 2 or tokenRun(text, toks[exe.start..exe.end], &.{"device_mod"}) == null)
        return "gives the device opener to more than the installed executable";
    for (toks, 0..) |t, i| {
        if (t.tag != .identifier or i + 2 >= toks.len or i < 3 or toks[i + 1].tag != .l_paren) continue;
        const method = tokenText(text, t);
        // `kline.module(…)`: its name written out.
        if (std.mem.eql(u8, method, "module") and !std.mem.eql(u8, tokenText(text, toks[i + 2]), "\"kline\"") and !std.mem.eql(u8, tokenText(text, toks[i + 2]), "\"kline_device\""))
            return "takes a module of libkline this test does not know";
        if (std.mem.eql(u8, method, "addImport") and !std.mem.eql(u8, tokenText(text, toks[i + 2]), "\"kline\"") and
            !(std.mem.eql(u8, tokenText(text, toks[i - 2]), "root_module") and std.mem.eql(u8, tokenText(text, toks[i - 4]), "refused")))
            return "adds an import other than in the known two places";
    }
    if (tokenRuns(text, toks, &.{"addWriteFiles"}) != 1 or tokenRuns(text, toks, &.{ ".", "expect_errors", "=" }) != 1)
        return "writes a source file other than the refused one";
    const list = spanOf(toks, text, &.{ "const", "boundary", "=", "[", "_", "]", "Boundary", "{" }) orelse return "has no boundary list this test knows";
    var roots: usize = 0;
    for (toks) |t| {
        if (t.tag != .string_literal) continue;
        const s = try literal(a, tokenText(text, t));
        if (std.mem.startsWith(u8, s, "src/") and std.mem.endsWith(u8, s, ".zig")) roots += 1;
    }
    if (roots != tokenRuns(text, toks[list.start..list.end], &.{ ".", "module", "=" }) + 2) return "makes a module its boundary list lacks";
    for ([_][]const u8{ "test_step", "core_tests" }) |step| {
        if (tokenRun(text, toks, &.{ step, ".", "dependOn", "(", "&", "refused", ".", "step", ")" }) == null) return "does not wait for the proofs of its boundary";
    }
    return null;
}

/// The methods by which a build links code no Zig source holds: refused in kline/build.zig,
/// whose module the installed executable links (final review C1, I1, round 2).
const kline_refused_calls = [_][]const u8{
    "addCSourceFile", "addCSourceFiles", "addObject",         "addObjectFile", "addAssemblyFile",
    "addLibraryPath", "linkLibrary",     "linkSystemLibrary", "addRPath",      "addFrameworkPath",
};
/// The system frameworks libkline links (macOS: its USB identity and serial port lookup).
const kline_frameworks = [_][]const u8{ "IOKit", "CoreFoundation" };

/// What kline/build.zig does that links into libkline code no Zig source holds, or null: a C
/// source, an object, an assembly file, a library or a library path, or a framework other than
/// the two it links. A module published but `kline` and `kline_device` (`kline_core` would hand
/// a package that depends on libkline its port). Also, as in build.zig: no optimize guard before the first `addModule`
/// (sweep M16), and no `run_cmd.step.dependOn(test_step)` (its CLI opens devices too).
fn klineBuildBreaks(a: std.mem.Allocator, text: [:0]const u8) !?[]const u8 {
    const toks = try tokensOf(a, text);
    var frameworks: usize = 0;
    for (toks, 0..) |t, i| {
        if (t.tag != .identifier or i < 1 or toks[i - 1].tag != .period or i + 1 >= toks.len or toks[i + 1].tag != .l_paren) continue;
        const method = tokenText(text, t);
        if (std.mem.eql(u8, method, "addModule")) {
            const name = if (i + 2 < toks.len) tokenText(text, toks[i + 2]) else "";
            if (!std.mem.eql(u8, name, "\"kline\"") and !std.mem.eql(u8, name, "\"kline_device\"")) return "publishes a module other than kline and kline_device";
        }
        for (kline_refused_calls) |r| if (std.ascii.startsWithIgnoreCase(method, r)) return "links code no Zig source holds into libkline";
        if (std.ascii.startsWithIgnoreCase(method, "link") and !std.mem.eql(u8, method, "linkFramework")) return "links code no Zig source holds into libkline";
        if (!std.mem.eql(u8, method, "linkFramework")) continue;
        const args = try callArgs(a, toks, i + 1) orelse return "has a call this test cannot read";
        const first = if (args.len > 0) toks[args[0].start..args[0].end] else &[_]std.zig.Token{};
        if (first.len != 1 or first[0].tag != .string_literal or !named(&kline_frameworks, try literal(a, tokenText(text, first[0]))))
            return "links code no Zig source holds into libkline";
        frameworks += 1;
    }
    if (frameworks != kline_frameworks.len) return "links code no Zig source holds into libkline";
    if (!optimizeGuarded(text, toks)) return "builds an optimize mode without bounds checks";
    if (tokenRun(text, toks, &.{ "run_cmd", ".", "step", ".", "dependOn", "(", "test_step", ")" }) == null)
        return "runs kline without waiting for its tests";
    return null;
}

fn readKlineBuild(a: std.mem.Allocator) ![:0]const u8 {
    const path = try std.fs.path.join(a, &.{ try packageDir(), "..", "kline", "build.zig" });
    return std.Io.Dir.cwd().readFileAllocOptions(std.testing.io, path, a, .unlimited, .of(u8), 0);
}

test "build.zig calls only the known build methods, installs and runs ediabasd only after its tests, tests the one it installs and refuses ReleaseFast and ReleaseSmall; kline/build.zig links no C, object or library, runs kline after its tests and refuses them too" {
    // Final review C1, I1: build.zig was read only for its source paths, so a C source (whose
    // constructor runs before main), a second executable installed beside the one the CLI's
    // tests and the symbol check run, a dev build in zig-out/bin, or an install no longer gated
    // by the tests passed every structure test. Cannot see: a method of the allow-list called
    // in a new way (a `path` naming a C file handed to a field rather than a method).
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const build = (try readPackageZig(a))[0];
    const kline_build = try readKlineBuild(a);
    if (try buildBreaks(a, build.text)) |why| {
        std.debug.print("build.zig {s}\n", .{why});
        return error.TestUnexpectedResult;
    }
    if (try klineBuildBreaks(a, kline_build)) |why| {
        std.debug.print("kline/build.zig {s}\n", .{why});
        return error.TestUnexpectedResult;
    }
    // One mutation per rule (P5-R35), each caught for its reason.
    const Mutation = struct { kline: bool = false, from: []const u8, to: []const u8, why: []const u8 };
    const install = "const install_exe = b.addInstallArtifact(exe, .{});";
    const gate = "install_exe.step.dependOn(core_tests);";
    const runner_install = "b.addInstallArtifact(runner, .{ .dest_dir = .{ .override = .{ .custom = \"dev\" } } })";
    const attach = "telegram.attach(core);";
    const guard = "if (optimize == .ReleaseFast or optimize == .ReleaseSmall) @panic(\"this build is Debug or ReleaseSafe only (-Doptimize=ReleaseSafe for the car)\");";
    for ([_]Mutation{
        .{ .from = install, .to = install ++ " exe.root_module.addCSourceFile(.{ .file = b.path(\"shim.c\") });", .why = "calls a build method the allow-list lacks" },
        .{ .from = install, .to = install ++ " exe.root_module.linkSystemLibrary(\"usb\", .{});", .why = "calls a build method the allow-list lacks" },
        .{ .from = install, .to = install ++ " b.installArtifact(replay_exe);", .why = "calls a build method the allow-list lacks" },
        .{ .from = runner_install, .to = "b.addInstallArtifact(runner, .{})", .why = "installs two artifacts to the default place" },
        .{ .from = install, .to = install ++ " _ = b.addInstallArtifact(replay_exe, .{ .dest_dir = .{ .override = .bin } });", .why = "installs an artifact other than the known three" },
        .{ .from = install, .to = "const install_rel = b.addInstallArtifact(exe, .{}); const install_exe = install_rel;", .why = "installs the executable other than as install_exe" },
        .{ .from = install, .to = "const exe_rel = b.addExecutable(.{ .name = \"ediabasd\", .root_module = exe.root_module }); const install_exe = b.addInstallArtifact(exe_rel, .{});", .why = "tests an executable other than the one it installs" },
        .{ .from = gate, .to = "", .why = "installs ediabasd without waiting for its tests" },
        .{ .from = install, .to = install ++ " _ = b.dependency(\"usb\", .{});", .why = "depends on a package other than kline" },
        .{ .kline = true, .from = attach, .to = attach ++ " mod.addCSourceFile(.{ .file = b.path(\"shim.c\") });", .why = "links code no Zig source holds into libkline" },
        .{ .kline = true, .from = attach, .to = attach ++ " mod.linkFramework(\"Other\", .{});", .why = "links code no Zig source holds into libkline" },
        .{ .from = guard, .to = "", .why = "builds an optimize mode without bounds checks" },
        .{ .from = " or optimize == .ReleaseSmall)", .to = ")", .why = "builds an optimize mode without bounds checks" },
        .{ .from = "run_cmd.step.dependOn(core_tests);", .to = "", .why = "runs ediabasd without waiting for its tests" },
        .{ .kline = true, .from = guard, .to = "", .why = "builds an optimize mode without bounds checks" },
        .{ .kline = true, .from = "run_cmd.step.dependOn(test_step);", .to = "", .why = "runs kline without waiting for its tests" },
        // The module boundary, and its proofs.
        .{ .kline = true, .from = "const core = b.createModule(.{", .to = "const core = b.addModule(\"kline_core\", .{", .why = "publishes a module other than kline and kline_device" },
        .{ .from = install, .to = install ++ " runner.root_module.addImport(\"device\", device_mod);", .why = "gives the device opener to more than the installed executable" },
        .{ .from = install, .to = install ++ " runner.root_module.addImport(\"d\", exe.root_module);", .why = "adds an import other than in the known two places" },
        .{ .from = install, .to = install ++ " mod.addImport(\"kline_device\", kline.module(\"kline_device\"));", .why = "takes libkline's device open other than once, for the device opener" },
        .{ .from = install, .to = install ++ " mod.addImport(\"kline\", kline.module(\"kline_\" ++ \"device\"));", .why = "takes a module of libkline this test does not know" },
        .{ .from = install, .to = install ++ " const w = b.addWriteFiles().add(\"x.zig\", \"\");", .why = "writes a source file other than the refused one" },
        .{ .from = ".{ .name = \"runner\", .module = runner.root_module, .engine = true },", .to = "", .why = "makes a module its boundary list lacks" },
        .{ .from = "core_tests.dependOn(&refused.step);", .to = "", .why = "does not wait for the proofs of its boundary" },
    }) |m| {
        const original: []const u8 = if (m.kline) kline_build else build.text;
        const at = std.mem.indexOf(u8, original, m.from) orelse {
            std.debug.print("{s} no longer holds {s}\n", .{ if (m.kline) "kline/build.zig" else "build.zig", m.from });
            return error.TestUnexpectedResult;
        };
        const mutated = try std.mem.concatWithSentinel(a, u8, &.{ original[0..at], m.to, original[at + m.from.len ..] }, 0);
        const why = (if (m.kline) try klineBuildBreaks(a, mutated) else try buildBreaks(a, mutated)) orelse {
            std.debug.print("not caught: {s}\n", .{m.to});
            return error.TestUnexpectedResult;
        };
        if (!std.mem.eql(u8, m.why, why)) {
            std.debug.print("{s}: caught as \"{s}\", not \"{s}\"\n", .{ m.to, why, m.why });
            return error.TestUnexpectedResult;
        }
    }
}

/// The Zig dev build on a recording (task 11): its main and its cable, under dev/. Built from
/// pieces, as the word may not be in this file outside its tests and its `testing` namespace.
const dev_build_main = "dev/re" ++ "play_main.zig";
const dev_build_cable = "dev/re" ++ "play_cable.zig";

/// What a file of the dev build does that breaks "names nothing under service/ but cable.zig",
/// or null: an import (tests too) of any file but the dev build's cable; a module but `std`,
/// `ediabasd` and `cli_options` (libkline among them); a member of the engine module but `cli`,
/// `config`, `service` and `testing`; `service` other than as `.service.cable` (the cable type
/// and nothing past it of service/); outside its tests, a `.testing` member (but `std.testing`)
/// other than as `.testing.<the recording opener>`; `@field` (a member named at compile time).
fn devBuildBreaks(a: std.mem.Allocator, f: Source) !?[]const u8 {
    const toks = try tokensOf(a, f.text);
    const mask = try testOnly(a, f.path, f.text, toks);
    const imports = importsOf(a, f) catch return "has an import these tests cannot follow";
    for (imports.files) |p| if (!std.mem.eql(u8, p, dev_build_cable)) return "imports a file other than the dev build's cable";
    for (imports.modules) |m| if (!named(&.{ "std", "ediabasd", "cli_options" }, m.name)) return "imports a module other than std, ediabasd or cli_options";
    for (imports.members("ediabasd")) |m| if (!named(&.{ "cli", "config", "service", "testing" }, m)) return "names an ediabasd member other than cli, config, service or testing";
    for (toks, 0..) |t, i| {
        if (t.tag == .builtin and std.mem.eql(u8, tokenText(f.text, t), "@field")) return "uses @field";
        if (t.tag != .identifier or i == 0 or toks[i - 1].tag != .period) continue;
        const id = try identName(a, tokenText(f.text, t));
        const next: ?[]const u8 = if (i + 2 < toks.len and toks[i + 1].tag == .period and toks[i + 2].tag == .identifier) try identName(a, tokenText(f.text, toks[i + 2])) else null;
        if (std.mem.eql(u8, id, "service")) {
            if (next == null or !std.mem.eql(u8, next.?, "cable")) return "names service/ other than cable.zig";
            if (i + 4 < toks.len and toks[i + 3].tag == .period and toks[i + 4].tag == .identifier and
                !std.mem.eql(u8, try identName(a, tokenText(f.text, toks[i + 4])), "Cable")) return "names service/ other than cable.zig";
        }
        const of_std = i >= 2 and toks[i - 2].tag == .identifier and std.mem.eql(u8, try identName(a, tokenText(f.text, toks[i - 2])), "std");
        if (!mask[i] and std.mem.eql(u8, id, "testing") and !of_std) {
            if (next == null or !std.mem.eql(u8, next.?, "re" ++ "play")) return "names a test helper other than the recording opener outside its tests";
        }
    }
    return null;
}

test "dev/replay_main.zig and dev/replay_cable.zig name nothing under service/ but cable.zig" {
    // The dev build is not part of the installed binary (the build.zig test, the closure walk,
    // and the symbol check in src/main.zig keep it out); this holds what it is built from: the
    // command line, the config, the cable type and the recording opener, and nothing of the
    // engine runner, the link, the interpreter or libkline by name. Then mutations, each caught
    // for the reason it gives.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    for ([_][]const u8{ dev_build_main, dev_build_cable }) |path| {
        const f = sourceAt(files, path) orelse return error.TestUnexpectedResult;
        if (try devBuildBreaks(a, f)) |why| {
            std.debug.print("{s} {s}\n", .{ path, why });
            return error.TestUnexpectedResult;
        }
    }
    const head = "const std = @import(\"std\");";
    const Mutation = struct { path: []const u8, to: []const u8, why: []const u8 };
    for ([_]Mutation{
        .{ .path = dev_build_cable, .to = head ++ " const E = @import(\"ediabasd\").service.engine_runner;", .why = "names service/ other than cable.zig" },
        .{ .path = dev_build_cable, .to = head ++ " const S = @import(\"ediabasd\").service.service;", .why = "names service/ other than cable.zig" },
        .{ .path = dev_build_cable, .to = head ++ " const C = @import(\"ediabasd\").service.cable.Holders;", .why = "names service/ other than cable.zig" },
        .{ .path = dev_build_main, .to = head ++ " const E = @import(\"../service/engine_runner.zig\");", .why = "imports a file other than the dev build's cable" },
        .{ .path = dev_build_main, .to = head ++ " const L = @import(\"ediabasd\").link;", .why = "names an ediabasd member other than cli, config, service or testing" },
        .{ .path = dev_build_cable, .to = head ++ " const I = @import(\"ediabasd\").inter" ++ "p;", .why = "names an ediabasd member other than cli, config, service or testing" },
        .{ .path = dev_build_cable, .to = head ++ " const F = @import(\"ediabasd\").front;", .why = "names an ediabasd member other than cli, config, service or testing" },
        .{ .path = dev_build_cable, .to = head ++ " const K = @import(\"kline\");", .why = "imports a module other than std, ediabasd or cli_options" },
        .{ .path = dev_build_cable, .to = head ++ " pub const R = @import(\"ediabasd\").testing.cable_rig;", .why = "names a test helper other than the recording opener outside its tests" },
        .{ .path = dev_build_cable, .to = head ++ " pub fn g(x: anytype) void { _ = @field(x, \"opener\"); }", .why = "uses @field" },
    }) |m| {
        imports_say_why = false;
        defer imports_say_why = true;
        const mutated = try mutatedFiles(a, files, m.path, head, m.to);
        const why = try devBuildBreaks(a, sourceAt(mutated, m.path).?) orelse {
            std.debug.print("not caught: {s}: {s}\n", .{ m.path, m.to });
            return error.TestUnexpectedResult;
        };
        if (!std.mem.eql(u8, m.why, why)) {
            std.debug.print("{s}: {s}: caught as \"{s}\", not \"{s}\"\n", .{ m.path, m.to, why, m.why });
            return error.TestUnexpectedResult;
        }
    }
}

/// The strings of the array declared `const <decl> = [_][]const u8{ ... };` in `text`, each
/// element's string pieces joined (`"a" ++ "b"` is "ab"); null if there is none or an element
/// is not string pieces.
fn stringArray(a: std.mem.Allocator, text: [:0]const u8, decl: []const u8) !?[]const []const u8 {
    const toks = try tokensOf(a, text);
    for (toks, 0..) |t, i| {
        if (t.tag != .keyword_const or i + 2 >= toks.len or toks[i + 1].tag != .identifier or !std.mem.eql(u8, tokenText(text, toks[i + 1]), decl)) continue;
        var j = i + 2;
        while (j < toks.len and toks[j].tag != .l_brace) j += 1;
        var out: std.ArrayList([]const u8) = .empty;
        var cur: std.ArrayList(u8) = .empty;
        var pieces: usize = 0;
        j += 1;
        while (j < toks.len) : (j += 1) switch (toks[j].tag) {
            .string_literal => {
                try cur.appendSlice(a, literal(a, tokenText(text, toks[j])) catch return null);
                pieces += 1;
            },
            .plus_plus => {},
            .comma, .r_brace => {
                if (pieces > 0) try out.append(a, try cur.toOwnedSlice(a));
                pieces = 0;
                if (toks[j].tag == .r_brace) return out.items;
            },
            else => return null,
        };
        return null;
    }
    return null;
}

test "the installed executable's needles for the dev build are each held to match the dev build's binary" {
    // src/main.zig's symbol check refuses names of the dev build on a recording; the dev build's
    // own test finds each of its `dev_build_needles` in its compiled binary. Here each of those
    // is one of main.zig's needles, and each needle of main.zig that names the dev build or the
    // recording opener is one of those: so every such needle is shown to match.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    const main_needles = (try stringArray(a, (sourceAt(files, "main.zig") orelse return error.TestUnexpectedResult).text, "needles")) orelse return error.TestUnexpectedResult;
    const dev_needles = (try stringArray(a, (sourceAt(files, dev_build_main) orelse return error.TestUnexpectedResult).text, "dev_build_needles")) orelse return error.TestUnexpectedResult;
    try std.testing.expect(dev_needles.len >= 8);
    try std.testing.expectEqual(0, try needlesApart(a, main_needles, dev_needles, false));
    // Mutations: a needle of the dev build main.zig does not hold, and one main.zig holds for
    // the dev build that the dev build does not find.
    try std.testing.expectEqual(1, try needlesApart(a, main_needles, try std.mem.concat(a, []const u8, &.{ dev_needles, &.{"x_not_in_main"} }), true));
    try std.testing.expectEqual(1, try needlesApart(a, try std.mem.concat(a, []const u8, &.{ main_needles, &.{"Re" ++ "playMore"} }), dev_needles, true));
}

/// How many of `in_dev` are not in `in_main`, and of `in_main` that name the dev build or the recording
/// opener (any case) are not in `in_dev`.
fn needlesApart(a: std.mem.Allocator, in_main: []const []const u8, in_dev: []const []const u8, quiet: bool) !usize {
    var n: usize = 0;
    for (in_dev) |d| if (!named(in_main, d)) {
        n += 1;
        if (!quiet) std.debug.print("main.zig's needles lack \"{s}\"\n", .{d});
    };
    for (in_main) |m| {
        const lower = try std.ascii.allocLowerString(a, m);
        const names_it = std.mem.indexOf(u8, lower, "re" ++ "play") != null or std.mem.eql(u8, m, "from" ++ "Config");
        if (names_it and !named(in_dev, m)) {
            n += 1;
            if (!quiet) std.debug.print("the dev build's needles lack \"{s}\"\n", .{m});
        }
    }
    return n;
}

/// What the word scan below counts in `files`: the word where it may not be (said unless
/// `quiet`), the files scanned, and of them the engine files and the command line's.
const WordScan = struct { found: usize = 0, scanned: usize = 0, in_root: usize = 0, engine: usize = 0, command_line: usize = 0 };

/// The files the command line is built from and that read the config (task 11).
const command_line_files = [_][]const u8{ "cli.zig", "main.zig", "front.zig", "stdio.zig", "health.zig", "config.zig" };

fn wordScan(a: std.mem.Allocator, files: []const Source, quiet: bool) !WordScan {
    const word = "re" ++ "play";
    var r: WordScan = .{};
    for (files) |f| {
        if (inNotInstalled(f.path)) continue;
        r.scanned += 1;
        if (named(&engine_files, f.path)) r.engine += 1;
        if (named(&command_line_files, f.path)) r.command_line += 1;
        const lower = try std.ascii.allocLowerString(a, f.text);
        var at: usize = 0;
        while (std.mem.indexOfPos(u8, lower, at, word)) |pos| : (at = pos + 1) {
            if ((std.mem.eql(u8, f.path, "root.zig") or std.mem.eql(u8, f.path, "structure_test.zig")) and try inTestingOrTests(a, f.text, pos)) {
                r.in_root += 1;
                continue;
            }
            r.found += 1;
            const line = std.mem.count(u8, f.text[0..pos], "\n") + 1;
            if (!quiet) std.debug.print("{s}:{d} holds the word\n", .{ f.path, line });
        }
    }
    return r;
}

test "outside link/, interp/, dev/ and testing/, no source file holds the word replay" {
    // Today's count is 0 (ruling P4-F8: root.zig holds the word only in its `testing` namespace, and
    // this file only in its tests). Catches the word in any case, in code, strings
    // or comments, in any file under src/. Cannot see it built from pieces; a replay switch would
    // still have to reach testing/replay.zig or libkline's replay open, which the tests above
    // catch.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = try readSources(a);
    const r = try wordScan(a, files, false);
    try std.testing.expectEqual(0, r.found);
    try std.testing.expect(r.scanned >= 15);
    // The engine runner and its cable are scanned as the other service files are (task 9 review,
    // Important 2).
    try std.testing.expectEqual(engine_files.len, r.engine);
    // So are the command line, its installed main, the front and the config (task 11: the dev
    // build's keys reach config.loadWith only as strings the dev build passes).
    try std.testing.expectEqual(command_line_files.len, r.command_line);
    // The `testing` namespace declares the replay opener.
    try std.testing.expect(r.in_root >= 2);
    // Mutations: the word in cli.zig and in main.zig, in any case, is found.
    for ([_]struct { path: []const u8, from: []const u8, to: []const u8 }{
        .{ .path = "cli.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); // Re" ++ "PLAY" },
        .{ .path = "cli.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); const k = \"re" ++ "play\";" },
        .{ .path = "main.zig", .from = "const std = @import(\"std\");", .to = "const std = @import(\"std\"); const k = \"re" ++ "playStrict\";" },
    }) |m| {
        const got = try wordScan(a, try mutatedFiles(a, files, m.path, m.from, m.to), true);
        if (got.found != 1) std.debug.print("{s}: {s}: found {d}\n", .{ m.path, m.to, got.found });
        try std.testing.expectEqual(1, got.found);
    }
}

/// Whether `pos` in root.zig or this file lies in the `testing` namespace or in a test declaration.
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

/// Where the interpreter may be named from: itself, the dev runner, the test helpers, root.zig
/// and this file. The job-service plan widens it on purpose, in the commit that gives the installed
/// binary `job` (ruling R-nointerp).
const interp_allowed = [_][]const u8{ "interp/", "dev/", "testing/", "root.zig", "structure_test.zig" };

/// The test helpers that a file outside those may import (for its own tests). Each is held to
/// the same rules as the installed files, so neither reaches the interpreter, the dev runner or
/// another helper (ruling R-nointerp, extended). A helper joins this list only if that holds.
const testing_allowed = [_][]const u8{ "testing/ecu.zig", "testing/sgbd_builder.zig" };

/// The link's files that must name the interpreter (ruling P4-R13 b): each imports the
/// interpreter's error codes, and obd.zig and live.zig its clock, live.zig its interface table;
/// obd_test.zig holds obd.zig's tests, which import what they did inside obd.zig.
/// They are scanned as the installed files are, but rule (a) is narrowed for them to
/// `link_interp_files`, and beside `testing_allowed` they may import the two helpers their own
/// tests use (`link_test_helpers`). Rule (d) keeps every other scanned file from importing one of
/// them or naming `.link`, so the waiver opens no way from an installed file to the interpreter.
/// A file under link/ that is not listed is held to every rule.
const link_names_interp = [_][]const u8{ "link/live.zig", "link/obd.zig", "link/obd_test.zig", "link/params.zig" };

/// The test helpers the listed link files' tests import: the link cases and the recording opener.
/// They are scanned with the link files' waiver (ruling P4-R15), and may import the link files.
const link_test_helpers = [_][]const u8{ "testing/link_cases.zig", "testing/re" ++ "play.zig" };

/// The interpreter's files a waived file may import, and no other of them: its error codes, its
/// clock, its interface table, the machine the table's members are handed, and the config
/// properties (merge review, Minor 4).
const link_interp_files = [_][]const u8{
    "inter" ++ "p/errors.zig",  "inter" ++ "p/clock.zig", "inter" ++ "p/iface.zig",
    "inter" ++ "p/machine.zig", "inter" ++ "p/props.zig",
};

/// The job service's files that must name the interpreter (plan 5; the merge of plan 4 into
/// it, merge-p4-report.md): they take three of its leaf files, never its engine: the clock
/// (time and sleep go through it, plan 5's Global Constraints), the result set and the numbers
/// it holds (what shaping answers). job_screen.zig is listed because its tests import
/// shaping.zig. Each is scanned with a waiver of the link files' kind: of the interpreter it may
/// import only `service_interp_files` and name no declaration, and beside `testing_allowed` it
/// may import the helper its tests run on (`service_test_helpers`). Rule (d) keeps every other
/// scanned file, the link files included, from importing one of them, so no installed file
/// reaches them. A file under service/ that is not listed is held to every rule. The plan 5 task
/// that gives the installed front the service changes this on purpose, as it widens
/// `interp_allowed`.
const service_names_interp = [_][]const u8{ "service/job_screen.zig", "service/runner.zig", "service/service.zig", "service/shaping.zig" };

/// The test helper the listed service files' tests import: the scripted runner. It is scanned
/// with their waiver, and may import them.
const service_test_helpers = [_][]const u8{"testing/scripted_runner.zig"};

/// The interpreter's files a listed service file or its helper may import, and no other of
/// them: three leaf files, which import nothing of the interpreter but each other (held by
/// "the service's three interpreter files import …", so a second hop is seen).
const service_interp_files = [_][]const u8{ "inter" ++ "p/clock.zig", "inter" ++ "p/numbers.zig", "inter" ++ "p/results.zig" };

/// The engine runner and the cable it is given (plan 5, task 9): the one place of service/ that
/// runs the interpreter on the link. Those two may import `engine_link_files` of the link. The
/// runner alone (`engine_runner_files`) is scanned with the service files' waiver and more: of
/// the interpreter it may import `engine_interp_files` (the engine and what building one takes)
/// and name no declaration; of the test helpers, `engine_test_helpers` beside the service's. The
/// cable has no other waiver: it is scanned as a plain file. Rule (d) keeps every other scanned
/// file from importing one of them, and the closure test keeps the installed front from
/// reaching them.
const engine_files = [_][]const u8{ "service/cable.zig", "service/engine_runner.zig", "service/device.zig" };
const engine_runner_files = [_][]const u8{"service/engine_runner.zig"};
const engine_interp_files = [_][]const u8{
    "inter" ++ "p/engine.zig",        "inter" ++ "p/clock.zig",   "inter" ++ "p/container.zig", "inter" ++ "p/iface.zig",
    "inter" ++ "p/iface_offline.zig", "inter" ++ "p/machine.zig", "inter" ++ "p/errors.zig",    "inter" ++ "p/props.zig",
    "inter" ++ "p/results.zig",       "inter" ++ "p/run.zig",
};
const engine_link_files = [_][]const u8{"link/live.zig"};
/// The engine files but the device opener, which is not in the engine module and has no path to
/// the link.
const engine_link_importers = [_][]const u8{ "service/cable.zig", "service/engine_runner.zig" };
/// The engine runner's tests' helpers: the cable over a recording, and the assembler its test
/// SGBDs are built with.
const engine_test_helpers = [_][]const u8{ "testing/cable_rig.zig", "testing/best_asm.zig" };

/// The front's file that builds the job service (plan 5, task 10): it may import the service
/// files on `service_names_interp` and the engine files; nothing of the interpreter or the link
/// itself (rules (a) and (d) hold for it as for any installed file). stdio.zig and health.zig
/// are not on it. Named file by file, lower case, as every list here.
const front_service_files = [_][]const u8{"front.zig"};
/// The test helpers each front file's tests run on (fix round 1, S6: per file, what it needs).
const front_test_helpers = [_]struct { file: []const u8, helper: []const u8 }{
    .{ .file = "front.zig", .helper = "testing/scripted_runner.zig" },
    // Task 15: every front is given a cable; the fronts whose requests reach none get this one.
    .{ .file = "front.zig", .helper = "testing/cable_rig.zig" },
    .{ .file = "cli.zig", .helper = "testing/scripted_runner.zig" },
    .{ .file = "cli.zig", .helper = "testing/cable_rig.zig" },
    .{ .file = "cli.zig", .helper = "testing/dry_once_stuck.zig" },
    .{ .file = "stdio.zig", .helper = "testing/scripted_runner.zig" },
    .{ .file = "stdio.zig", .helper = "testing/cable_rig.zig" },
    .{ .file = "stdio.zig", .helper = "testing/dry_once_stuck.zig" },
};

/// The command line (task 11): it imports service/cable.zig for the Cable type of its setup's
/// function, and no other engine file; what it does with that type is `cliBreaks`'s.
const cli_cable_files = [_][]const u8{"cli.zig"};

fn frontHelper(path: []const u8, imported: []const u8) bool {
    for (front_test_helpers) |h| if (std.ascii.eqlIgnoreCase(h.file, path) and std.ascii.eqlIgnoreCase(h.helper, imported)) return true;
    return false;
}

/// The folders whose files reach src/'s other files as `../NAME.zig` (plan 5's service/, both
/// the files on `service_names_interp` and the others; merge-p4-report.md). From a file directly
/// in one of them, an import path may have one `..` segment, as its first segment: such a path
/// cannot leave src/ and come back, and where it lands is held to every other rule as any path
/// is. Any other `..` from such a file is refused, as from an installed file (ruling P4-R13 c).
const parent_once_folders = [_][]const u8{"service/"};

/// Whether `path` is a file directly in one of `parent_once_folders` and `target` has one `..`
/// segment, its first.
fn parentOnce(path: []const u8, target: []const u8) bool {
    const in_folder = for (parent_once_folders) |folder| {
        if (std.mem.startsWith(u8, path, folder) and std.mem.indexOfScalar(u8, path[folder.len..], '/') == null) break true;
    } else false;
    if (!in_folder or !std.mem.startsWith(u8, target, "../")) return false;
    return !hasParentSegment(target["../".len..]);
}

/// Whether `code` (a source file with its whole-line comments left out) names the interpreter:
/// an import path into its folder, a declaration `.interp` (ediabasd.interp, root.interp,
/// @This().interp), or the name as a string (@field). Built from pieces so that this file does
/// not name it itself.
fn namesInterp(code: []const u8, std_is_std: bool) bool {
    const name = "inter" ++ "p";
    if (std.mem.indexOf(u8, code, name ++ "/") != null) return true;
    return namesDecl(code, name, std_is_std);
}

/// Whether `code` names the declaration `name` of some namespace (`.name` not followed by more
/// of an identifier) or the name as a string (`"name"`, for @field). `@import("std").testing`
/// is the standard library's, not this module's, and does not count; nor does `std.testing`
/// when `std_is_std` (the file's `std` is the standard library: `stdIsStd`).
fn namesDecl(code: []const u8, comptime name: []const u8, std_is_std: bool) bool {
    if (std.mem.indexOf(u8, code, "\"" ++ name ++ "\"") != null) return true;
    return namesMember(code, name, std_is_std);
}

/// `namesDecl` without the string: `.name` not followed by more of an identifier, the standard
/// library's aside. For `link`, whose name main.zig's symbol needles hold as a string piece.
fn namesMember(code: []const u8, comptime name: []const u8, std_is_std: bool) bool {
    var at: usize = 0;
    while (std.mem.indexOfPos(u8, code, at, "." ++ name)) |i| : (at = i + 1) {
        const after = i + 1 + name.len;
        if (after < code.len and (std.ascii.isAlphanumeric(code[after]) or code[after] == '_')) continue;
        const before = code[0..i];
        if (std.mem.endsWith(u8, before, "@import(\"std\")")) continue;
        if (std_is_std and std.mem.endsWith(u8, before, "std") and
            (before.len == 3 or !(isIdent(before[before.len - 4]) or before[before.len - 4] == '.'))) continue;
        return true;
    }
    return false;
}

/// Whether every `std` in `code` is the standard library: each is the name bound by
/// `const std = @import("std");` or is written `std.member`, never `x.std`. A file that binds
/// `std` to anything else (`const std = @import("build_options");`, a parameter, a capture)
/// gets no exemption for `std.testing` (final review B, Minor 1).
fn stdIsStd(a: std.mem.Allocator, code: []const u8) !bool {
    const text = try a.dupeZ(u8, code);
    const toks = try tokensOf(a, text);
    for (toks, 0..) |t, j| {
        if (t.tag != .identifier or !std.mem.eql(u8, try identName(a, tokenText(text, t)), "std")) continue;
        if (try bindsModule(a, text, toks, j, "std")) continue;
        if (j > 0 and toks[j - 1].tag == .period) return false;
        if (j + 1 < toks.len and toks[j + 1].tag == .period) continue;
        return false;
    }
    return true;
}

fn isIdent(c: u8) bool {
    return std.ascii.isAlphanumeric(c) or c == '_';
}

/// Whether `code` hands the string `"name"` to @field as the field's name: `@field(x, "name")`,
/// spaces aside. A string piece elsewhere (`"name" ++ …`, an array element) is not.
fn fieldNamed(code: []const u8, comptime name: []const u8) bool {
    const call = "@" ++ "field(";
    var at: usize = 0;
    while (std.mem.indexOfPos(u8, code, at, call)) |i| : (at = i + 1) {
        // The second argument: after the first comma outside any nested parentheses.
        var depth: usize = 0;
        var j = i + call.len;
        const comma = while (j < code.len) : (j += 1) {
            switch (code[j]) {
                '(' => depth += 1,
                ')' => if (depth == 0) break null else {
                    depth -= 1;
                },
                ',' => if (depth == 0) break j,
                else => {},
            }
        } else null;
        const c = comma orelse continue;
        const arg = std.mem.trimStart(u8, code[c + 1 ..], " \t\r\n");
        if (std.mem.startsWith(u8, arg, "\"" ++ name ++ "\"")) return true;
    }
    return false;
}

/// The index of the quote that ends the string literal opening at `start`, escapes skipped.
fn stringEnd(code: []const u8, start: usize) ?usize {
    var j = start + 1;
    while (j < code.len) : (j += 1) {
        switch (code[j]) {
            '\\' => j += 1,
            '"' => return j,
            '\n' => return null,
            else => {},
        }
    }
    return null;
}

/// `target`, an import path written in the file at `path` (both relative to the source folder,
/// with `/`), as a path relative to the source folder.
fn importedPath(a: std.mem.Allocator, path: []const u8, target: []const u8) ![]const u8 {
    var parts: std.ArrayList([]const u8) = .empty;
    var dir = std.mem.splitScalar(u8, path, '/');
    while (dir.next()) |part| try parts.append(a, part);
    _ = parts.pop(); // the file's own name
    var rest = std.mem.splitScalar(u8, target, '/');
    while (rest.next()) |part| {
        if (part.len == 0 or std.mem.eql(u8, part, ".")) continue;
        if (std.mem.eql(u8, part, "..") and parts.items.len > 0 and !std.mem.eql(u8, parts.items[parts.items.len - 1], "..")) {
            _ = parts.pop();
        } else try parts.append(a, part);
    }
    return std.mem.join(a, "/", parts.items);
}

/// Whether an import path has a `..` segment.
fn hasParentSegment(target: []const u8) bool {
    var parts = std.mem.splitScalar(u8, target, '/');
    while (parts.next()) |part| if (std.mem.eql(u8, part, "..")) return true;
    return false;
}

/// What `code` (the file at `path`, whole-line comments left out, `@"…"` identifiers decoded)
/// does that a file outside the interpreter, the dev runner and the test helpers may not, or
/// null: (a) name the interpreter, (b) import from `dev/` or name a `.dev` declaration, (c)
/// import a `testing/` file not on `testing_allowed` or name a `.testing` declaration, (d)
/// import a file of `link_names_interp` or name the `link` declaration (`.link`, or the string
/// `"link"` given to @field), (e) import a path that leaves the source folder (absolute paths
/// included), or, from an installed file (one on none of `testing_allowed`, `link_names_interp`
/// and `link_test_helpers`), any path with a `..` segment (ruling P4-R13 c: so
/// `../src/dev/run_jobs.zig` cannot come back in by another way), but for one leading `..` from a
/// file in `parent_once_folders`. Import paths are read as Zig reads them, escapes decoded, and
/// compared without regard to letter case. A file on `link_names_interp` or `link_test_helpers`
/// (ruling P4-R15) is exempt from (d), may import `link_test_helpers`, and of the interpreter may
/// import only `link_interp_files` and name no declaration. A file on `service_names_interp` or
/// `service_test_helpers` may likewise import `service_test_helpers` and, of the interpreter,
/// only `service_interp_files`; any other scanned file that imports one of those breaks (d). A
/// service helper is exempt from the `..` rule as the other helpers are; a listed service file
/// is not.
fn breaksNoInterp(a: std.mem.Allocator, path: []const u8, code: []const u8) !?[]const u8 {
    const link_file = named(&link_names_interp, path) or named(&link_test_helpers, path);
    const service_helper = named(&service_test_helpers, path);
    const engine_file = named(&engine_files, path);
    const engine_runner_file = named(&engine_runner_files, path);
    const service_file = named(&service_names_interp, path) or service_helper or engine_runner_file;
    const front_service_file = named(&front_service_files, path);
    const helper = named(&testing_allowed, path);
    const std_is_std = try stdIsStd(a, code);
    if (if (link_file or service_file) namesDecl(code, "inter" ++ "p", std_is_std) else namesInterp(code, std_is_std)) return "reaches the interpreter";
    if (namesDecl(code, "dev", std_is_std)) return "names the module's dev runner (.dev)";
    if (namesDecl(code, "testing", std_is_std)) return "names the module's test helpers (.testing)";
    if (!link_file and (namesMember(code, "link", std_is_std) or fieldNamed(code, "link"))) return "names the link (.link), whose files name the interpreter";
    var at: usize = 0;
    while (std.mem.indexOfPos(u8, code, at, "@import")) |i| {
        at = i + 1;
        // `@import`, `(` and a string literal, whitespace between as Zig allows it. Anything else
        // (a comment before the path, a multi-line string, a string that does not end) compiles
        // or not, but this scan cannot read it: a break, never a skip (as importsOf).
        const unreadable = "has an import this test cannot read";
        const paren = std.mem.indexOfNonePos(u8, code, i + "@import".len, " \t\r\n") orelse return unreadable;
        if (code[paren] != '(') return unreadable;
        const start = std.mem.indexOfNonePos(u8, code, paren + 1, " \t\r\n") orelse return unreadable;
        if (code[start] != '"') return unreadable;
        const end = stringEnd(code, start) orelse return unreadable;
        const target = try literal(a, code[start .. end + 1]);
        if (!std.mem.endsWith(u8, target, ".zig")) continue;
        if (std.mem.startsWith(u8, target, "/")) return try std.fmt.allocPrint(a, "imports a path outside the source folder ({s})", .{target});
        // Compared without regard to letter case: on macOS `Dev/x.zig` is `dev/x.zig`, and Zig
        // compiles it (every list here is lower case).
        const imported = try std.ascii.allocLowerString(a, try importedPath(a, path, target));
        if (std.mem.eql(u8, imported, "..") or std.mem.startsWith(u8, imported, "../")) return try std.fmt.allocPrint(a, "imports a path outside the source folder ({s})", .{target});
        if (!link_file and !helper and !service_helper and hasParentSegment(target) and !parentOnce(path, target)) return try std.fmt.allocPrint(a, "imports a path with a .. segment ({s})", .{target});
        if (std.mem.startsWith(u8, imported, "inter" ++ "p/") and !(link_file and named(&link_interp_files, imported)) and !(service_file and named(&service_interp_files, imported)) and !(engine_runner_file and named(&engine_interp_files, imported))) return try std.fmt.allocPrint(a, "reaches the interpreter ({s})", .{imported});
        if (std.mem.startsWith(u8, imported, "dev/")) return try std.fmt.allocPrint(a, "imports the dev runner ({s})", .{imported});
        if (std.mem.startsWith(u8, imported, "testing/")) {
            if (!named(&testing_allowed, imported) and !(link_file and named(&link_test_helpers, imported)) and !(service_file and named(&service_test_helpers, imported)) and !(engine_runner_file and named(&engine_test_helpers, imported)) and !frontHelper(path, imported)) {
                return try std.fmt.allocPrint(a, "imports a test helper that is not on the list ({s})", .{imported});
            }
        }
        if (!link_file and named(&link_names_interp, imported) and !(named(&engine_link_importers, path) and named(&engine_link_files, imported))) return try std.fmt.allocPrint(a, "imports a link file that names the interpreter ({s})", .{imported});
        if (!service_file and !(front_service_file and named(&service_names_interp, imported)) and !frontHelper(path, imported) and (named(&service_names_interp, imported) or named(&service_test_helpers, imported))) return try std.fmt.allocPrint(a, "imports a service file that names the interpreter ({s})", .{imported});
        const cli_cable = named(&cli_cable_files, path) and std.mem.eql(u8, imported, "service/cable.zig");
        if (!engine_file and !front_service_file and !cli_cable and named(&engine_files, imported)) return try std.fmt.allocPrint(a, "imports the engine runner ({s})", .{imported});
    }
    return null;
}

test "R-nointerp: no source file outside the interpreter, the dev runner and the test helpers reaches the interpreter" {
    // The installed ediabasd (main.zig, front.zig and the files they import) reaches the
    // interpreter only through the job service's files (since plan 5, task 15 it runs jobs on
    // the device): this holds that by a test, not by lazy compilation alone. A file is
    // scanned unless it is in interp/, dev/ or testing/, or is root.zig or this file; the helpers on
    // testing_allowed are scanned too, as the installed files import them. The link files on
    // link_names_interp, and the helpers on link_test_helpers that they import, are scanned with
    // their waiver (rulings P4-R13 b, P4-R15); so are the service files on service_names_interp
    // and the helper on service_test_helpers (merge-p4-report.md).
    const io = std.testing.io;
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var dir = try std.Io.Dir.cwd().openDir(io, @import("build_options").src_dir, .{ .iterate = true });
    defer dir.close(io);
    var walker = try dir.walk(a);
    defer walker.deinit();
    var files: usize = 0;
    var helpers: usize = 0;
    var link_files: usize = 0;
    var link_helpers: usize = 0;
    var service_files: usize = 0;
    var service_helpers: usize = 0;
    var engine_seen: usize = 0;
    var found: usize = 0;
    next: while (try walker.next(io)) |entry| {
        if (entry.kind != .file or !isZigName(entry.basename)) continue;
        const helper = named(&testing_allowed, entry.path);
        const link_helper = named(&link_test_helpers, entry.path);
        const service_helper = named(&service_test_helpers, entry.path);
        if (!helper and !link_helper and !service_helper) for (interp_allowed) |allowed| {
            if (std.mem.startsWith(u8, entry.path, allowed) and (allowed[allowed.len - 1] == '/' or entry.path.len == allowed.len)) continue :next;
        };
        files += 1;
        if (helper) helpers += 1;
        if (link_helper) link_helpers += 1;
        if (named(&link_names_interp, entry.path)) link_files += 1;
        if (service_helper) service_helpers += 1;
        if (named(&service_names_interp, entry.path)) service_files += 1;
        if (named(&engine_files, entry.path)) engine_seen += 1;
        const text = try entry.dir.readFileAlloc(io, entry.basename, a, .unlimited);
        var code: std.ArrayList(u8) = .empty;
        var lines = std.mem.splitScalar(u8, text, '\n');
        while (lines.next()) |line| {
            if (std.mem.startsWith(u8, std.mem.trimStart(u8, line, " \t"), "//")) continue;
            try code.appendSlice(a, line);
            try code.append(a, '\n');
        }
        const path = try std.mem.replaceOwned(u8, a, entry.path, "\\", "/");
        // `@"link"` is `link`, as the compiler reads it (merge review, Minor 1).
        const decoded = try decodedText(a, path, try a.dupeZ(u8, code.items));
        if (try breaksNoInterp(a, path, decoded)) |why| {
            found += 1;
            std.debug.print("{s} {s}\n", .{ path, why });
        }
    }
    // The scan saw main.zig, front.zig and the rest of this folder's own files, and each helper
    // on the list, and each listed link and service file (one renamed or moved fails here, not
    // silently).
    try std.testing.expect(files >= 15 + testing_allowed.len + link_names_interp.len + link_test_helpers.len + service_names_interp.len + service_test_helpers.len);
    try std.testing.expectEqual(testing_allowed.len, helpers);
    try std.testing.expectEqual(link_names_interp.len, link_files);
    try std.testing.expectEqual(link_test_helpers.len, link_helpers);
    try std.testing.expectEqual(service_names_interp.len, service_files);
    try std.testing.expectEqual(service_test_helpers.len, service_helpers);
    try std.testing.expectEqual(engine_files.len, engine_seen);
    try std.testing.expectEqual(0, found);
}

test "the service's three interpreter files import nothing of the interpreter but each other, and nothing of the link, the dev runner, the test helpers or the root" {
    // R-nointerp lets the listed service files import service_interp_files and no other file of
    // the interpreter, but it does not scan interp/: an import of the engine from one of the
    // three would be a second hop it never sees (merge review of plan 4 into plan 5, m2). Each
    // of them, read with the tokenizer (an import it cannot read fails), may import the other
    // two, and any other file only outside interp/, link/, dev/ and testing/ and other than
    // root.zig: such files are scanned by R-nointerp themselves. Of modules, std and builtin.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var seen: usize = 0;
    var bad: usize = 0;
    for (try readSources(a)) |f| {
        if (!named(&service_interp_files, f.path)) continue;
        seen += 1;
        const imports = try importsOf(a, f);
        for (imports.files) |imported| {
            const held = for ([_][]const u8{ "inter" ++ "p/", "link/", "dev/", "testing/" }) |folder| {
                if (std.mem.startsWith(u8, imported, folder)) break true;
            } else std.mem.eql(u8, imported, "root.zig");
            if (held and !named(&service_interp_files, imported)) {
                std.debug.print("{s} imports {s}\n", .{ f.path, imported });
                bad += 1;
            }
        }
        for (imports.modules) |m| {
            if (!std.mem.eql(u8, m.name, "std") and !std.mem.eql(u8, m.name, "builtin")) {
                std.debug.print("{s} imports the module {s}\n", .{ f.path, m.name });
                bad += 1;
            }
        }
    }
    try std.testing.expectEqual(service_interp_files.len, seen);
    try std.testing.expectEqual(0, bad);
}

test "R-nointerp: the engine runner's waiver and no more (plan 5, task 9)" {
    // Each case is a mutation of the engine files or of a file beside them that the scan must
    // catch; the last ones are what the waiver lets through.
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const name = "inter" ++ "p";
    const Case = struct { path: []const u8, code: []const u8, why: ?[]const u8 };
    for ([_]Case{
        // Another service file imports the engine runner or the cable.
        .{ .path = "service/service.zig", .code = "const r = @import(\"engine_runner.zig\");", .why = "imports the engine runner" },
        .{ .path = "health.zig", .code = "const c = @import(\"service/cable.zig\");", .why = "imports the engine runner" },
        // The engine runner reaches past its list: the interpreter's host, a link file not
        // listed, a test helper not listed.
        .{ .path = "service/engine_runner.zig", .code = "const h = @import(\"../" ++ name ++ "/host.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/engine_runner.zig", .code = "const o = @import(\"../link/obd.zig\");", .why = "imports a link file" },
        .{ .path = "service/engine_runner.zig", .code = "const r = @import(\"../testing/re" ++ "play.zig\");", .why = "imports a test helper" },
        .{ .path = "service/engine_runner.zig", .code = "_ = x.link;", .why = "names the link" },
        .{ .path = "service/engine_runner.zig", .code = "const e = @import(\"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        // What the waiver allows.
        .{ .path = "service/engine_runner.zig", .code = "const e = @import(\"../" ++ name ++ "/engine.zig\"); const l = @import(\"../link/live.zig\"); const r = @import(\"runner.zig\"); const c = @import(\"../testing/cable_rig.zig\");", .why = null },
        .{ .path = "service/cable.zig", .code = "const l = @import(\"../link/live.zig\");", .why = null },
        // The cable's waiver is the link's Live and no more (task 9 review, Minor 4).
        .{ .path = "service/cable.zig", .code = "const e = @import(\"../" ++ name ++ "/engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/cable.zig", .code = "const e = @import(\"../" ++ name ++ "/clock.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/cable.zig", .code = "_ = @import(\"root\")." ++ name ++ ".engine;", .why = "reaches the interpreter" },
        .{ .path = "service/cable.zig", .code = "const c = @import(\"../testing/cable_rig.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "service/cable.zig", .code = "const r = @import(\"runner.zig\");", .why = "imports a service file that names the interpreter" },
        // The same, with a folder or file name in another letter case (on macOS the same file):
        // the lists are matched without regard to it (final review B, Minor 2, on this branch's
        // lists).
        .{ .path = "service/service.zig", .code = "const r = @import(\"Engine_Runner.zig\");", .why = "imports the engine runner" },
        .{ .path = "health.zig", .code = "const c = @import(\"Service/Cable.zig\");", .why = "imports the engine runner" },
        .{ .path = "service/engine_runner.zig", .code = "const h = @import(\"../INTER" ++ "P/host.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/engine_runner.zig", .code = "const o = @import(\"../Link/Obd.zig\");", .why = "imports a link file" },
        .{ .path = "service/engine_runner.zig", .code = "const r = @import(\"../Testing/Re" ++ "play.zig\");", .why = "imports a test helper" },
        .{ .path = "service/engine_runner.zig", .code = "const e = @import(\"../DEV/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "service/cable.zig", .code = "const e = @import(\"../Inter" ++ "p/Engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/cable.zig", .code = "const c = @import(\"../testing/Cable_Rig.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "service/cable.zig", .code = "const r = @import(\"Runner.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "describe.zig", .code = "const s = @import(\"Service/Shaping.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "sgbd.zig", .code = "const s = @import(\"testing/Scripted_Runner.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "service/service.zig", .code = "const e = @import(\"../Inter" ++ "p/Engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/request.zig", .code = "const l = @import(\"../LINK/live.zig\");", .why = "imports a link file that names the interpreter" },
        // Task 10: front.zig and stdio.zig may import the service and the engine files, and in
        // their tests the helpers of both; nothing of the interpreter or the link; health.zig
        // none of it.
        .{ .path = "front.zig", .code = "const s = @import(\"service/service.zig\"); const e = @import(\"service/engine_runner.zig\"); const c = @import(\"service/cable.zig\");", .why = null },
        .{ .path = "stdio.zig", .code = "const r = @import(\"testing/scripted_runner.zig\"); const c = @import(\"testing/cable_rig.zig\");", .why = null },
        .{ .path = "front.zig", .code = "const l = @import(\"link/live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "front.zig", .code = "const k = @import(\"" ++ name ++ "/clock.zig\");", .why = "reaches the interpreter" },
        .{ .path = "stdio.zig", .code = "const r = @import(\"testing/re" ++ "play.zig\");", .why = "imports a test helper that is not on the list" },
        // Fix round 1 (S5, S6): each front file's waiver is its own.
        .{ .path = "stdio.zig", .code = "const e = @import(\"service/engine_runner.zig\");", .why = "imports the engine runner" },
        .{ .path = "stdio.zig", .code = "const c = @import(\"service/cable.zig\");", .why = "imports the engine runner" },
        .{ .path = "stdio.zig", .code = "const s = @import(\"service/service.zig\");", .why = "imports a service file that names the interpreter" },
        // Task 15: front.zig's and cli.zig's tests give their fronts the cable no request opens.
        .{ .path = "front.zig", .code = "const c = @import(\"testing/cable_rig.zig\");", .why = null },
        .{ .path = "front.zig", .code = "const c = @import(\"testing/re" ++ "play.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "front.zig", .code = "const c = @import(\"testing/best_asm.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "front.zig", .code = "const t = @import(\"testing/link_cases.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "health.zig", .code = "const c = @import(\"testing/cable_rig.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "health.zig", .code = "const r = @import(\"testing/scripted_runner.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "health.zig", .code = "const e = @import(\"service/engine_runner.zig\");", .why = "imports the engine runner" },
        .{ .path = "front.zig", .code = "_ = ediabasd.link.live;", .why = "names the link" },
        .{ .path = "health.zig", .code = "const s = @import(\"service/service.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "main.zig", .code = "const e = @import(\"service/engine_runner.zig\");", .why = "imports the engine runner" },
    }) |c| {
        const got = try breaksNoInterp(a, c.path, c.code);
        if (c.why) |w| {
            std.testing.expect(got != null and std.mem.startsWith(u8, got.?, w)) catch |e| {
                std.debug.print("{s}: {s}: {?s}\n", .{ c.path, c.code, got });
                return e;
            };
        } else try std.testing.expectEqual(null, got);
    }
    // Since task 10 the front reaches the engine files (by non-test imports, through service/).
    try std.testing.expect(!unreachableFromFront("service/engine_runner.zig"));
    try std.testing.expect(!unreachableFromFront("service/cable.zig"));
    try std.testing.expect(!unreachableFromFront("service/service.zig"));
    try std.testing.expect(unreachableFromFront("Link/live.zig"));
    // The replay-word scan skips neither (task 9 review, Important 2).
    try std.testing.expect(!inNotInstalled("service/engine_runner.zig"));
    try std.testing.expect(!inNotInstalled("service/cable.zig"));
}

test "R-nointerp: what counts as naming the interpreter, the dev runner or a test helper" {
    const name = "inter" ++ "p";
    for ([_][]const u8{ "const e = @import(\"" ++ name ++ "/engine.zig\");", "_ = ediabasd." ++ name ++ ".engine.Engine;", "const i = root." ++ name ++ ";", "@field(root, \"" ++ name ++ "\")", "x." ++ name }) |code| {
        try std.testing.expect(namesInterp(code, true));
    }
    for ([_][]const u8{ "\"no_" ++ name ++ "reter\"", "the " ++ name ++ "reter", "x." ++ name ++ "reter" }) |code| {
        try std.testing.expect(!namesInterp(code, true));
    }
    const a = std.testing.allocator;
    var arena = std.heap.ArenaAllocator.init(a);
    defer arena.deinit();
    const Case = struct { path: []const u8, code: []const u8, why: []const u8 = "" };
    // Each breaks a rule, the one `why` begins: (a), (b), (c), then (d) and (e).
    for ([_]Case{
        .{ .path = "testing/ecu.zig", .code = "const e = @import(\"../" ++ name ++ "/engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "main.zig", .code = "const r = @import(\"dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "testing/ecu.zig", .code = "const r = @import( \"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "front.zig", .code = "_ = ediabasd.dev.run_jobs.runJobs;", .why = "names the module's dev runner" },
        .{ .path = "front.zig", .code = "_ = @field(ediabasd, \"dev\");", .why = "names the module's dev runner" },
        .{ .path = "sgbd.zig", .code = "const t = @import(\"testing/trace_follow.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "testing/ecu.zig", .code = "const t = @import(\"trace_follow.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "testing/sgbd_builder.zig", .code = "const t = @import(\"../testing/coverage_model.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "sgbd.zig", .code = "const t = @import(\"testing/../testing/coverage_model.zig\");", .why = "imports a path with a .. segment" },
        .{ .path = "front.zig", .code = "_ = ediabasd.testing.ecu;", .why = "names the module's test helpers" },
        .{ .path = "front.zig", .code = "_ = @import(\"root\").testing;", .why = "names the module's test helpers" },
        // `std.testing` is the standard library's only where `std` is (final review B, Minor 1:
        // build.zig can bind the engine module under an options name).
        .{ .path = "x.zig", .code = "const std = @import(\"build_options\");\npub const C = std.testing.link_cases;", .why = "names the module's test helpers" },
        .{ .path = "x.zig", .code = "const std = @import(\"std\");\n_ = ediabasd.std.testing;", .why = "names the module's test helpers" },
        // (d): a file off the list reaches a listed link file, by path or through the module.
        .{ .path = "front.zig", .code = "const l = @import(\"link/live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "testing/ecu.zig", .code = "const o = @import(\"../link/obd.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "health.zig", .code = "_ = ediabasd.link.live.Live;", .why = "names the link (.link)" },
        // A listed link file has no other waiver, and a link file off the list none.
        .{ .path = "link/obd.zig", .code = "const r = @import(\"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "link/live.zig", .code = "const t = @import(\"../testing/trace_follow.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "link/new.zig", .code = "const e = @import(\"../" ++ name ++ "/errors.zig\");", .why = "reaches the interpreter" },
        .{ .path = "link/new.zig", .code = "_ = ediabasd." ++ name ++ ".errors;", .why = "reaches the interpreter" },
        // The waiver lets a link file or a link helper import only the interpreter files on
        // link_interp_files, and name none of its declarations (merge review, Minor 4).
        .{ .path = "link/live.zig", .code = "const e = @import(\"../" ++ name ++ "/engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "link/obd.zig", .code = "_ = @import(\"root\")." ++ name ++ ".engine;", .why = "reaches the interpreter" },
        .{ .path = "testing/link_cases.zig", .code = "const h = @import(\"../" ++ name ++ "/host.zig\");", .why = "reaches the interpreter" },
        // The link helpers are held to the link files' rules (ruling P4-R15).
        .{ .path = "testing/re" ++ "play.zig", .code = "const r = @import(\"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "testing/link_cases.zig", .code = "const t = @import(\"trace_follow.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "testing/link_cases.zig", .code = "_ = @import(\"root\").dev;", .why = "names the module's dev runner" },
        // An installed file or a front helper may not import a link helper (merge review, Minor 2).
        .{ .path = "sgbd.zig", .code = "const c = @import(\"testing/link_cases.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "testing/ecu.zig", .code = "const r = @import(\"re" ++ "play.zig\");", .why = "imports a test helper that is not on the list" },
        // The forms a text scan of the raw file missed (merge review, Minor 1): read as Zig reads
        // them, they are the link, an escaped path into it, and absolute paths.
        .{ .path = "front.zig", .code = "_ = ediabasd.@\"link\".live;", .why = "names the link (.link)" },
        .{ .path = "front.zig", .code = "_ = ediabasd.@\"l\\x69nk\".live;", .why = "names the link (.link)" },
        .{ .path = "front.zig", .code = "_ = @field(ediabasd, \"link\");", .why = "names the link (.link)" },
        .{ .path = "front.zig", .code = "_ = @field(ediabasd, \"link\" ).live;", .why = "names the link (.link)" },
        .{ .path = "front.zig", .code = "const l = @import(\"link/l\\x69ve.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "main.zig", .code = "const r = @import(\"\\x2e\\x2e/src/dev/run_jobs.zig\");", .why = "imports a path outside the source folder" },
        .{ .path = "main.zig", .code = "const l = @import(\"/x/src/link/live.zig\");", .why = "imports a path outside the source folder" },
        .{ .path = "link/obd.zig", .code = "const l = @import(\"/x/src/dev/run_jobs.zig\");", .why = "imports a path outside the source folder" },
        // An import whose path is not the next token (a comment between, a multi-line string)
        // compiles, but the scan cannot read it, so it is a break; that the next token is read
        // past whitespace, and a space before the parenthesis, as Zig reads them (merge review
        // of plan 4 into plan 5, I1).
        .{ .path = "link/live.zig", .code = "const e = @import( // why\n    \"../" ++ name ++ "/engine.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "front.zig", .code = "const l = @import( // why\n    \"link/live.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "testing/ecu.zig", .code = "const r = @import( // why\n    \"../dev/run_jobs.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "front.zig", .code = "const s = @import( // why\n    \"service/service.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "service/service.zig", .code = "const r = @import( // why\n    \"../dev/run_jobs.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "testing/scripted_runner.zig", .code = "const r = @import( // why\n    \"../dev/run_jobs.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "service/service.zig", .code = "const e = @import( // why\n    \"../" ++ name ++ "/engine.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "testing/scripted_runner.zig", .code = "const e = @import( // why\n    \"../" ++ name ++ "/engine.zig\");", .why = "has an import this test cannot read" },
        .{ .path = "main.zig", .code = "const r = @import(\n    \\\\dev/run_jobs.zig\n);", .why = "has an import this test cannot read" },
        .{ .path = "main.zig", .code = "const r = @import(\"dev/run_jobs.zig", .why = "has an import this test cannot read" },
        .{ .path = "main.zig", .code = "const r = @import (\"dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "main.zig", .code = "const r = @import\n(\n    \"dev/run_jobs.zig\",\n);", .why = "imports the dev runner" },
        // (e): out of the source folder and back (ruling P4-R13 c), from an installed file, a
        // helper or a link file.
        .{ .path = "main.zig", .code = "const r = @import(\"../src/dev/run_jobs.zig\");", .why = "imports a path outside the source folder" },
        .{ .path = "testing/ecu.zig", .code = "const t = @import(\"../../src/testing/trace_follow.zig\");", .why = "imports a path outside the source folder" },
        .{ .path = "link/obd.zig", .code = "const r = @import(\"../../src/dev/run_jobs.zig\");", .why = "imports a path outside the source folder" },
        .{ .path = "svc/x.zig", .code = "const c = @import(\"../config.zig\");", .why = "imports a path with a .. segment" },
        // service/ reaches src/'s files by one leading `..` only (merge-p4-report.md): not two, not
        // one after a folder, not from a folder below it, not out and back.
        .{ .path = "service/request.zig", .code = "const c = @import(\"../link/../config.zig\");", .why = "imports a path with a .. segment" },
        .{ .path = "service/request.zig", .code = "const c = @import(\"x/../../config.zig\");", .why = "imports a path with a .. segment" },
        .{ .path = "service/deep/x.zig", .code = "const c = @import(\"../config.zig\");", .why = "imports a path with a .. segment" },
        .{ .path = "service/request.zig", .code = "const r = @import(\"../../src/dev/run_jobs.zig\");", .why = "imports a path outside the source folder" },
        // Where one leading `..` lands is held to every rule.
        .{ .path = "service/request.zig", .code = "const r = @import(\"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "service/request.zig", .code = "const t = @import(\"../testing/trace_follow.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "service/request.zig", .code = "const l = @import(\"../link/live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "service/error_map.zig", .code = "const c = @import(\"../" ++ name ++ "/clock.zig\");", .why = "reaches the interpreter" },
        // A listed service file may import only its three interpreter files, name none of its
        // declarations, and has no other waiver.
        .{ .path = "service/service.zig", .code = "const e = @import(\"../" ++ name ++ "/engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/runner.zig", .code = "const e = @import(\"../" ++ name ++ "/errors.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/shaping.zig", .code = "_ = @import(\"root\")." ++ name ++ ".results;", .why = "reaches the interpreter" },
        .{ .path = "service/service.zig", .code = "const r = @import(\"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "service/service.zig", .code = "const t = @import(\"../testing/link_cases.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "service/service.zig", .code = "const l = @import(\"../link/live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "service/runner.zig", .code = "_ = ediabasd.link.live;", .why = "names the link (.link)" },
        .{ .path = "service/service.zig", .code = "const c = @import(\"../../src/" ++ name ++ "/clock.zig\");", .why = "imports a path outside the source folder" },
        .{ .path = "testing/scripted_runner.zig", .code = "const e = @import(\"../" ++ name ++ "/engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "testing/scripted_runner.zig", .code = "const r = @import(\"../dev/run_jobs.zig\");", .why = "imports the dev runner" },
        // (d): no other scanned file imports a listed service file or its helper (front.zig and
        // stdio.zig may since task 10: front_service_files, front_test_helpers).
        .{ .path = "health.zig", .code = "const s = @import(\"service/service.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "describe.zig", .code = "const s = @import(\"service/shaping.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "service/request.zig", .code = "const s = @import(\"runner.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "service/new.zig", .code = "const s = @import(\"job_screen.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "testing/ecu.zig", .code = "const s = @import(\"../service/service.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "link/live.zig", .code = "const s = @import(\"../service/runner.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "service/new.zig", .code = "const c = @import(\"../" ++ name ++ "/clock.zig\");", .why = "reaches the interpreter" },
        .{ .path = "sgbd.zig", .code = "const s = @import(\"testing/scripted_runner.zig\");", .why = "imports a test helper that is not on the list" },
        // The command line imports service/cable.zig and no other engine or service file, and of
        // the test helpers only the scripted runner (task 11) and the cable no request opens
        // (task 15).
        .{ .path = "cli.zig", .code = "const e = @import(\"service/engine_runner.zig\");", .why = "imports the engine runner" },
        .{ .path = "cli.zig", .code = "const s = @import(\"service/service.zig\");", .why = "imports a service file that names the interpreter" },
        .{ .path = "cli.zig", .code = "const t = @import(\"testing/link_cases.zig\");", .why = "imports a test helper that is not on the list" },
        // Task 15: the device opener takes the link's types from service/cable.zig, through the
        // engine module, and nothing of the link or the interpreter by path; nothing imports it
        // by path.
        .{ .path = "service/device.zig", .code = "const l = @import(\"../link/live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "service/device.zig", .code = "const o = @import(\"../link/obd.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "service/device.zig", .code = "const k = @import(\"../" ++ name ++ "/clock.zig\");", .why = "reaches the interpreter" },
        .{ .path = "service/device.zig", .code = "const t = @import(\"../testing/cable_rig.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "main.zig", .code = "const d = @import(\"service/device.zig\");", .why = "imports the engine runner" },
        .{ .path = "health.zig", .code = "const d = @import(\"service/device.zig\");", .why = "imports the engine runner" },
        .{ .path = "cli.zig", .code = "const r = @import(\"dev/re" ++ "play_cable.zig\");", .why = "imports the dev runner" },
        .{ .path = "health.zig", .code = "const c = @import(\"service/cable.zig\");", .why = "imports the engine runner" },
        .{ .path = "main.zig", .code = "const c = @import(\"service/cable.zig\");", .why = "imports the engine runner" },
        // A folder or file name in another letter case: on macOS's file system it is the same
        // file, and Zig compiles it (merge re-review of plan 4 into plan 5, O1; final review B,
        // Minor 2).
        .{ .path = "link/live.zig", .code = "const e = @import(\"../INTER" ++ "P/engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "link/obd.zig", .code = "const e = @import(\"../Inter" ++ "p/Engine.zig\");", .why = "reaches the interpreter" },
        .{ .path = "main.zig", .code = "const r = @import(\"Dev/run_jobs.zig\");", .why = "imports the dev runner" },
        .{ .path = "front.zig", .code = "const l = @import(\"Link/live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "front.zig", .code = "const l = @import(\"link/Live.zig\");", .why = "imports a link file that names the interpreter" },
        .{ .path = "sgbd.zig", .code = "const t = @import(\"Testing/trace_follow.zig\");", .why = "imports a test helper that is not on the list" },
        .{ .path = "testing/ecu.zig", .code = "const r = @import(\"../DEV/run_jobs.zig\");", .why = "imports the dev runner" },
    }) |c| {
        // As the scan hands each file over: `@"…"` identifiers decoded.
        const code = try decodedText(arena.allocator(), c.path, try arena.allocator().dupeZ(u8, c.code));
        const why = try breaksNoInterp(arena.allocator(), c.path, code) orelse {
            std.debug.print("{s}: {s} breaks no rule\n", .{ c.path, c.code });
            return error.TestUnexpectedResult;
        };
        if (!std.mem.startsWith(u8, why, c.why)) {
            std.debug.print("{s}: {s}: \"{s}\", not \"{s}\"\n", .{ c.path, c.code, why, c.why });
            return error.TestUnexpectedResult;
        }
    }
    // None breaks a rule: the standard library's testing, a device path, the helpers on the list.
    for ([_]Case{
        // Task 15: the command line's tests give their fronts the cable no request opens; the
        // device opener takes what it needs from the engine module.
        .{ .path = "cli.zig", .code = "const t = @import(\"testing/cable_rig.zig\");" },
        .{ .path = "service/device.zig", .code = "const e = @import(\"ediabasd\"); const c = e.service.cable; const h = e.health;" },
        .{ .path = "front.zig", .code = "const std = @import(\"std\");\nconst testing = std.testing; _ = @import(\"std\").testing;" },
        .{ .path = "config.zig", .code = "const p = \"/dev/cu.usbserial-X\"; _ = x.device; _ = y.devices;" },
        .{ .path = "sgbd.zig", .code = "const e = @import(\"testing/ecu.zig\"); const b = @import(\"testing/sgbd_builder.zig\");" },
        .{ .path = "testing/sgbd_builder.zig", .code = "const sgbd = @import(\"../sgbd.zig\"); const e = @import(\"ecu.zig\");" },
        // A listed link file names the interpreter, the other link files and its tests' helpers.
        .{ .path = "link/live.zig", .code = "const i = @import(\"../" ++ name ++ "/iface.zig\"); const o = @import(\"obd.zig\"); const c = @import(\"../testing/link_cases.zig\"); const r = @import(\"../testing/re" ++ "play.zig\");" },
        .{ .path = "link/params.zig", .code = "const e = @import(\"../" ++ name ++ "/errors.zig\"); const o = @import(\"../link/obd.zig\");" },
        // The link helpers import the link files, each other and the listed interpreter files.
        .{ .path = "testing/link_cases.zig", .code = "const l = @import(\"../link/live.zig\"); const m = @import(\"../" ++ name ++ "/machine.zig\"); const r = @import(\"re" ++ "play.zig\");" },
        .{ .path = "testing/re" ++ "play.zig", .code = "const o = @import(\"../link/obd.zig\"); const c = @import(\"link_cases.zig\");" },
        // The word link elsewhere: a string piece (main.zig's symbol needles), a longer name.
        .{ .path = "main.zig", .code = "const n = \"link\" ++ \"_cases.\"; _ = x.linked; _ = y.link_cases;" },
        // service/'s files reach src/'s by one leading `..`, and each other.
        .{ .path = "service/request.zig", .code = "const d = @import(\"../describe.zig\"); const w = @import(\"../win1252.zig\"); const e = @import(\"error_map.zig\");" },
        .{ .path = "describe.zig", .code = "const e = @import(\"service/error_map.zig\");" },
        // A listed service file names its three interpreter files, the other service files and
        // its tests' helpers; the scripted runner names them and the listed service files.
        .{ .path = "service/service.zig", .code = "const c = @import(\"../" ++ name ++ "/clock.zig\"); const r = @import(\"runner.zig\"); const s = @import(\"../testing/scripted_runner.zig\"); const b = @import(\"../testing/sgbd_builder.zig\");" },
        .{ .path = "service/shaping.zig", .code = "const r = @import(\"../" ++ name ++ "/results.zig\"); const n = @import(\"../" ++ name ++ "/numbers.zig\");" },
        .{ .path = "testing/scripted_runner.zig", .code = "const c = @import(\"../" ++ name ++ "/clock.zig\"); const s = @import(\"../service/runner.zig\"); const j = @import(\"../service/job_screen.zig\");" },
        .{ .path = "cli.zig", .code = "const c = @import(\"service/cable.zig\"); const s = @import(\"testing/scripted_runner.zig\"); const f = @import(\"front.zig\");" },
    }) |c| {
        const code = try decodedText(arena.allocator(), c.path, try arena.allocator().dupeZ(u8, c.code));
        try std.testing.expectEqual(null, try breaksNoInterp(arena.allocator(), c.path, code));
    }
}
