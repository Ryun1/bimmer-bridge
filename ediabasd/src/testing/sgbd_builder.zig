//! Writes a small SGBD file in the layout sgbd.zig reads: a port of `SgbdBuilder` in
//! vm-agent/EdiabasAgent.Tests/SgbdFileTests.cs. Text is given as UTF-8 and written as Latin-1
//! (as the C# builder's Encoding.Latin1 does: a character above U+00FF becomes `?`).
//! For tests only: give it an arena; running out of memory panics, so calls chain.

const std = @import("std");
const Allocator = std.mem.Allocator;

const xor: u8 = 0xF7;
const plain_header = 0xA0;
const magic = "@EDIABAS OBJECT";

const JobSpec = struct { name: []const u8, code: ?[]const u8, of: ?[]const u8 };
const TableSpec = struct { name: []const u8, cells: []const []const []const u8 };

pub const SgbdBuilder = struct {
    arena: Allocator,
    jobs: std.ArrayList(JobSpec) = .empty,
    tables: std.ArrayList(TableSpec) = .empty,
    info_text: std.ArrayList(u8) = .empty,
    no_info: bool = false,
    file_type: u32 = 1,
    string_size: u32 = 0,
    uses_names: []const []const u8 = &.{},
    is_listable: bool = false,

    pub fn init(arena: Allocator) SgbdBuilder {
        return .{ .arena = arena };
    }

    /// Appends `text` to the info section as it is.
    pub fn info(self: *SgbdBuilder, text: []const u8) *SgbdBuilder {
        self.info_text.appendSlice(self.arena, text) catch oom();
        return self;
    }

    /// A job in the job table, and `JOBNAME:<name>\n<description>` in the info section. A null
    /// `code` is one zero byte.
    pub fn job(self: *SgbdBuilder, name: []const u8, description: []const u8, code: ?[]const u8) *SgbdBuilder {
        self.jobs.append(self.arena, .{ .name = name, .code = code, .of = null }) catch oom();
        _ = self.info("JOBNAME:");
        _ = self.info(name);
        _ = self.info("\n");
        return self.info(description);
    }

    /// A job in the job table that the info section does not describe.
    pub fn bareJob(self: *SgbdBuilder, name: []const u8) *SgbdBuilder {
        self.jobs.append(self.arena, .{ .name = name, .code = null, .of = null }) catch oom();
        return self;
    }

    /// A job in the job table with this code (null: one zero byte), whose description, if any,
    /// the caller writes with info(): for blocks job() cannot write (a name not as the table
    /// has it, two blocks for one name).
    pub fn codeJob(self: *SgbdBuilder, name: []const u8, code: ?[]const u8) *SgbdBuilder {
        self.jobs.append(self.arena, .{ .name = name, .code = code, .of = null }) catch oom();
        return self;
    }

    /// A job in the job table with the same code offset as `of`.
    pub fn alias(self: *SgbdBuilder, name: []const u8, of: []const u8) *SgbdBuilder {
        self.jobs.append(self.arena, .{ .name = name, .code = null, .of = of }) catch oom();
        return self;
    }

    /// No info section: the header's info offset is -1, as in upstream's test files.
    pub fn noInfo(self: *SgbdBuilder) *SgbdBuilder {
        self.no_info = true;
        return self;
    }

    /// The column names, then the rows.
    pub fn table(self: *SgbdBuilder, name: []const u8, header_then_rows: []const []const []const u8) *SgbdBuilder {
        self.tables.append(self.arena, .{ .name = name, .cells = header_then_rows }) catch oom();
        return self;
    }

    /// The file type at 0x10: 1 is a .prg (the default), 0 a group file.
    pub fn fileType(self: *SgbdBuilder, t: u32) *SgbdBuilder {
        self.file_type = t;
        return self;
    }

    /// The string register size at 0x18. The default 0 is read by EdiabasLib as 1024.
    pub fn stringSize(self: *SgbdBuilder, n: u32) *SgbdBuilder {
        self.string_size = n;
        return self;
    }

    /// The SGBDs this one uses (their jobs join its own), at 0x7C. Default none.
    pub fn uses(self: *SgbdBuilder, names: []const []const u8) *SgbdBuilder {
        self.uses_names = names;
        return self;
    }

    /// A version-info block (0x6C bytes, all zero) at 0x94 and, when the file uses nothing, an
    /// empty uses list at 0x7C, both after everything else, so that upstream's BESTDIS lists the
    /// file (its dumpInfo and dumpUses seek to those offsets unchecked and throw on -1). For the
    /// DS2 census fixtures only (ruling P10-F1): without it the bytes are what they always were,
    /// so no other fixture, trace or golden file moves.
    pub fn listable(self: *SgbdBuilder) *SgbdBuilder {
        self.is_listable = true;
        return self;
    }

    pub fn build(self: *const SgbdBuilder) []u8 {
        const a = self.arena;
        var w: Body = .{ .a = a };

        // Job code: each job's bytes (one zero byte when none are given), then the job table, so
        // the last job's code runs to the job table.
        var code_offsets: std.StringHashMapUnmanaged(i32) = .empty;
        for (self.jobs.items) |j| {
            if (j.of != null) continue;
            code_offsets.put(a, j.name, w.here()) catch oom();
            w.xorBytes(j.code orelse &.{0});
        }

        const job_table_at = w.here();
        w.plainInt(@intCast(self.jobs.items.len));
        for (self.jobs.items) |j| {
            w.xorName(j.name);
            w.xorInt(code_offsets.get(j.of orelse j.name).?);
        }

        // Table cells, then the table index.
        var cell_offsets: std.ArrayList(i32) = .empty;
        for (self.tables.items) |t| {
            cell_offsets.append(a, w.here()) catch oom();
            for (t.cells) |row| {
                for (row) |cell| {
                    w.xorBytes(latin1(a, cell));
                    w.xorBytes(&.{0});
                }
            }
        }

        const table_index_at = w.here();
        w.xorInt(@intCast(self.tables.items.len));
        for (self.tables.items, cell_offsets.items) |t, at| {
            w.xorName(t.name);
            w.xorInt(at);
            w.xorInt(0);
            w.xorInt(@intCast(t.cells[0].len));
            w.xorInt(@intCast(t.cells.len - 1));
        }

        var info_at: i32 = -1;
        if (!self.no_info) {
            info_at = w.here();
            const text = latin1(a, self.info_text.items);
            w.plainInt(@intCast(text.len));
            w.xorBytes(text);
        }

        // The uses list: a plain count, then each name NUL-padded to 0x100 (EdiabasNet.ReadAllUses).
        var uses_at: i32 = -1;
        if (self.uses_names.len > 0) {
            uses_at = w.here();
            w.plainInt(@intCast(self.uses_names.len));
            for (self.uses_names) |name| w.xorField(name, 0x100);
        }

        // listable(): the version info (EdiabasNet.ReadVersionInfos and BESTDIS dumpInfo read
        // 0x6C XOR'd bytes), then, with no uses, a plain count of none (ReadAllUses, dumpUses).
        var version_at: i32 = -1;
        if (self.is_listable) {
            version_at = w.here();
            w.xorBytes(&([_]u8{0} ** 0x6C));
            if (uses_at == -1) {
                uses_at = w.here();
                w.plainInt(0);
            }
        }

        const out = a.alloc(u8, plain_header + w.bytes.items.len) catch oom();
        @memset(out[0..plain_header], 0);
        @memcpy(out[0..magic.len], magic);
        // What EdiabasLib reads when it opens the file (EdiabasNet.GetFileType, GetJobList,
        // ReadAllUses, ReadVersionInfos): a negative version-info offset is no version info.
        std.mem.writeInt(u32, out[0x10..][0..4], self.file_type, .little);
        std.mem.writeInt(u32, out[0x18..][0..4], self.string_size, .little);
        std.mem.writeInt(i32, out[0x7C..][0..4], uses_at, .little);
        std.mem.writeInt(i32, out[0x94..][0..4], version_at, .little);
        std.mem.writeInt(i32, out[0x84..][0..4], table_index_at, .little);
        std.mem.writeInt(i32, out[0x88..][0..4], job_table_at, .little);
        std.mem.writeInt(i32, out[0x90..][0..4], info_at, .little);
        @memcpy(out[plain_header..], w.bytes.items);
        return out;
    }
};

/// Everything after the plain header.
const Body = struct {
    a: Allocator,
    bytes: std.ArrayList(u8) = .empty,

    fn here(w: *const Body) i32 {
        return @intCast(plain_header + w.bytes.items.len);
    }

    fn xorBytes(w: *Body, bytes: []const u8) void {
        for (bytes) |b| w.bytes.append(w.a, b ^ xor) catch oom();
    }

    fn xorInt(w: *Body, v: i32) void {
        var buf: [4]u8 = undefined;
        std.mem.writeInt(i32, &buf, v, .little);
        w.xorBytes(&buf);
    }

    fn plainInt(w: *Body, v: i32) void {
        var buf: [4]u8 = undefined;
        std.mem.writeInt(i32, &buf, v, .little);
        w.bytes.appendSlice(w.a, &buf) catch oom();
    }

    /// The name, NUL-padded to 0x40.
    fn xorName(w: *Body, name: []const u8) void {
        w.xorField(name, 0x40);
    }

    /// The text, NUL-padded to `size` bytes.
    fn xorField(w: *Body, text: []const u8, comptime size: usize) void {
        var field = [_]u8{0} ** size;
        const bytes = latin1(w.a, text);
        @memcpy(field[0..bytes.len], bytes);
        w.xorBytes(&field);
    }
};

/// UTF-8 to Latin-1, as .NET's Encoding.Latin1 writes it: a character above U+00FF is `?`.
fn latin1(a: Allocator, utf8: []const u8) []u8 {
    var out: std.ArrayList(u8) = .empty;
    var it = (std.unicode.Utf8View.init(utf8) catch @panic("the builder takes UTF-8")).iterator();
    while (it.nextCodepoint()) |cp| {
        out.append(a, if (cp <= 0xFF) @intCast(cp) else '?') catch oom();
    }
    return out.items;
}

fn oom() noreturn {
    @panic("out of memory");
}

const testing = std.testing;
const sgbd = @import("../sgbd.zig");

fn headerI32(data: []const u8, at: usize) i32 {
    return std.mem.readInt(i32, data[at..][0..4], .little);
}

test "a built file has the run-time header: file type 1, no uses, and the reader still reads it" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("INITIALISIERUNG", "", &.{ 0x1D, 0x00 }).job("FILE_READ", "", null).bareJob("X").build();

    try testing.expectEqual(1, headerI32(data, 0x10));
    try testing.expectEqual(0, headerI32(data, 0x18));
    try testing.expectEqual(-1, headerI32(data, 0x7C));
    try testing.expectEqual(-1, headerI32(data, 0x94));

    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, data, &diag);
    try testing.expectEqual(3, f.jobs.len);
    for ([_][]const u8{ "INITIALISIERUNG", "FILE_READ", "X" }, f.jobs) |e, j| try testing.expectEqualStrings(e, j.name);
    try testing.expectEqualSlices(u8, &.{ 0x1D, 0x00 }, try f.jobCode(a, "INITIALISIERUNG"));
}

test "file type, string size and uses are written where EdiabasLib reads them" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.fileType(0).stringSize(2048).uses(&.{ "base1", "base2" }).job("A", "", null).build();

    try testing.expectEqual(0, headerI32(data, 0x10));
    try testing.expectEqual(2048, headerI32(data, 0x18));
    const at: usize = @intCast(headerI32(data, 0x7C));
    try testing.expectEqual(2, headerI32(data, at));
    for ([_][]const u8{ "base1", "base2" }, 0..) |name, i| {
        const field = data[at + 4 + i * 0x100 ..][0..0x100];
        var plain: [0x100]u8 = undefined;
        for (field, &plain) |x, *p| p.* = x ^ xor;
        try testing.expectEqualStrings(name, std.mem.sliceTo(&plain, 0));
    }
    try testing.expectEqual(data.len, at + 4 + 2 * 0x100);

    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, data, &diag);
    try testing.expectEqualStrings("A", f.jobs[0].name);
}

test "listable() adds a version-info block at 0x94 and an empty uses list at 0x7C, and changes nothing else" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var plain: SgbdBuilder = .init(a);
    const before = plain.info("ECU:X\n").job("INITIALISIERUNG", "", &.{ 0x1D, 0x00 }).job("A", "ARG:N\n", null).build();
    var opt: SgbdBuilder = .init(a);
    const after = opt.info("ECU:X\n").job("INITIALISIERUNG", "", &.{ 0x1D, 0x00 }).job("A", "ARG:N\n", null).listable().build();

    // The default is untouched: both offsets -1 (the reason BESTDIS cannot list a fixture).
    try testing.expectEqual(-1, headerI32(before, 0x7C));
    try testing.expectEqual(-1, headerI32(before, 0x94));
    // The opt-in only appends: the version info, then a plain count of no uses.
    try testing.expectEqual(before.len + 0x6C + 4, after.len);
    try testing.expectEqual(@as(i32, @intCast(before.len)), headerI32(after, 0x94));
    try testing.expectEqual(@as(i32, @intCast(before.len + 0x6C)), headerI32(after, 0x7C));
    try testing.expectEqual(0, headerI32(after, before.len + 0x6C));
    for (after[before.len..][0..0x6C]) |x| try testing.expectEqual(xor, x);
    var same = try a.dupe(u8, after[0..before.len]);
    std.mem.writeInt(i32, same[0x7C..][0..4], -1, .little);
    std.mem.writeInt(i32, same[0x94..][0..4], -1, .little);
    try testing.expectEqualSlices(u8, before, same);

    var diag: sgbd.Diagnostic = .{};
    const f = try sgbd.parse(a, after, &diag);
    try testing.expectEqual(2, f.jobs.len);

    // A file that uses others keeps its uses list; only the version info is added.
    var uses: SgbdBuilder = .init(a);
    const with_uses = uses.uses(&.{"base1"}).job("A", "", null).listable().build();
    var uses_plain: SgbdBuilder = .init(a);
    const without = uses_plain.uses(&.{"base1"}).job("A", "", null).build();
    try testing.expectEqual(without.len + 0x6C, with_uses.len);
    try testing.expectEqual(headerI32(without, 0x7C), headerI32(with_uses, 0x7C));
    try testing.expectEqual(@as(i32, @intCast(without.len)), headerI32(with_uses, 0x94));
}
