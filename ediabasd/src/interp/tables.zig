//! An SGBD's tables as EdiabasLib reads them while a job runs, a 1:1 port of ReadAllTables
//! (EdiabasNet.cs:4992), ReadTable (:5038), IndexTable (:5065), GetTableString (:5101) and the
//! lookups the table opcodes call (GetTableIndex :5115 to GetTableEntry :5289). ops_tables.zig
//! holds the opcodes and which file and row a job has selected.
//!
//! Layout as EdiabasLib reads it: 0x84 holds the plain int32 offset of the table list (none when
//! negative); there an XORed int32 count, then a 0x50-byte XORed entry per table: the name in
//! 0x40 bytes (trimmed of trailing zeros only), then uint32s: 0x40 the offset of the table's
//! cells, 0x48 its column count, 0x4C its row count (the column names not counted). The cells
//! are XORed, zero-terminated, one after the other: row 0 is the column names, then the rows.
//!
//! The list is read whole (`read`, which OpenSgbdFs runs at open, :3946); a table's cells are
//! walked only when GetTableIndex finds it (IndexTable), and a column's seek dictionary is built
//! on the first seek in that column. Every read is bounds-checked: what would be upstream's
//! EndOfStreamException, OverflowException or Dictionary.Add's ArgumentException is Corrupt here,
//! and nothing is read outside the file. Names and cells stay Windows-1252 bytes, compared
//! upper-cased by the interpreter's one upper-case table (win1252.upper_byte), as upstream
//! compares its ToUpper(Culture) strings.

const std = @import("std");
const win1252 = @import("../win1252.zig");
const numbers = @import("numbers.zig");
const Allocator = std.mem.Allocator;

/// Corrupt: the table list or a table's cells do not fit the file, the count is negative, or a
/// table or column name occurs twice (ignoring case).
pub const Error = error{ OutOfMemory, Corrupt };

/// _tableItemBuffer (Net:2525): the most bytes of one cell a read takes.
pub const cell_size = 1024;

/// A row as the lookups give it: `row` -1 for a bad table or column (the caller raises
/// BIP-0010), and on a miss the last row, (Int32)(Rows - 1).
pub const Seek = struct { found: bool, row: i32 };

/// GetTableEntry (Net:5289): the cell's text, or null for one of three reasons. Only
/// column_invalid is told apart by tabget (its `columnInvalid`).
pub const Entry = union(enum) {
    /// Valid until the next lookup: it lies in the item buffer, as upstream's does.
    text: []const u8,
    table_invalid,
    column_invalid,
    row_invalid,
};

/// The table file and row a job has selected (ediabas._tableFs, _tableIndex, _tableRowIndex,
/// Net:2521). `file` null is no table file (_tableFs null: GetTableFs gives the SGBD itself).
pub const Selection = struct {
    file: ?File = null,
    table: i32 = -1,
    row: i32 = -1,

    /// CloseTableFs (Net:3988): no table file, no table, no row.
    pub fn close(self: *Selection) void {
        self.* = .{};
    }
};

/// A table file other than the SGBD: a file of the program (the base file a job runs from) or
/// one tabsetex opened (ops_tables.Cache's).
pub const File = union(enum) { unit: u16, other: u32 };

const xor: u8 = 0xF7;
/// .NET's Array.MaxLength: `new EdValueType[Rows + 1][]` (Net:5072) throws past it. `Rows + 1`
/// is a UInt32 sum, unchecked: a row count of $FFFFFFFF is 0 entries, which does not throw.
const array_max_length = 0x7FFFFFC7;

/// TableInfo (Net:2403).
const Table = struct {
    /// The name's bytes, trimmed of trailing zeros (TrimEnd('\0')).
    name: []const u8,
    column_offset: u32,
    columns: u32,
    rows: u32,
    /// TableEntries != null: IndexTable has run on this TableInfos. `forget` clears it.
    indexed: bool = false,
    /// What IndexTable found. It depends on the file's bytes only, so a forgotten table keeps it
    /// and a later IndexTable takes it as it is.
    walk: ?*Walk = null,
};

const Walk = struct {
    /// TableEntries.Length: `Rows + 1` as UInt32, so 0 for a row count of $FFFFFFFF.
    entries: u32,
    /// TableEntries: each cell's offset, row by row, row 0 the column names.
    cells: []u32,
    /// ColumnNameDict.
    names: NameMap,
    /// SeekColumnStringDicts and SeekColumnValueDicts: allocated, one slot per column, on the
    /// table's first seek of that kind (Net:5195, :5246); a column's dictionary on its first seek.
    text_seek: ?[]?NameMap = null,
    value_seek: ?[]?std.AutoHashMapUnmanaged(u32, u32) = null,
};

/// Keys compared as upstream compares its ToUpper(Culture) keys.
const Upper = struct {
    pub fn hash(_: Upper, s: []const u8) u64 {
        var h = std.hash.Wyhash.init(0);
        var buf: [64]u8 = undefined;
        var i: usize = 0;
        while (i < s.len) {
            const n = @min(buf.len, s.len - i);
            for (s[i..][0..n], buf[0..n]) |c, *u| u.* = win1252.upper_byte[c];
            h.update(buf[0..n]);
            i += n;
        }
        return h.final();
    }

    pub fn eql(_: Upper, a: []const u8, b: []const u8) bool {
        if (a.len != b.len) return false;
        for (a, b) |x, y| {
            if (win1252.upper_byte[x] != win1252.upper_byte[y]) return false;
        }
        return true;
    }
};
const NameMap = std.HashMapUnmanaged([]const u8, u32, Upper, std.hash_map.default_max_load_percentage);

/// A seek dictionary is made with room for the column's rows, so filling it never moves it:
/// growing by doubling was more than half the time of a first seek in a table of 5,000 rows. For at
/// most this many rows: the row count is the file's, and a file of very many equal cells must
/// not get megabytes of room for a dictionary of a few entries. Past it the dictionary grows.
/// The bound is per column sought (about 2.8 MB for a text dictionary, 1.2 MB for a value one).
const seek_reserve_rows = 1 << 16;

/// The room a seek dictionary of a walked table starts with: its rows (entries less the column
/// names), capped.
fn seekReserve(entries: u32) u32 {
    return @min(entries -| 1, seek_reserve_rows);
}

/// TableInfos (Net:2427): one file's tables.
pub const Tables = struct {
    arena: Allocator,
    /// The whole file, still XORed.
    data: []const u8,
    /// TableInfoArray.
    list: []Table,
    /// TableNameDict.
    by_name: NameMap,
    /// _tableItemBuffer: where a cell's text is decoded.
    item: [cell_size]u8 = undefined,
    /// The cells IndexTable has walked in this file, over all its tables, each table counted
    /// once (an index once built is kept, and never walked or counted again). README D33.
    cells_indexed: u64 = 0,

    /// ReadAllTables (Net:4992): the list, every table's header, none of its cells. Corrupt when
    /// the file ends before 0x88, the list or an entry runs past the end, the count is negative,
    /// or two names are equal ignoring case.
    pub fn read(arena: Allocator, data: []const u8) Error!Tables {
        var self: Tables = .{ .arena = arena, .data = data, .list = &.{}, .by_name = .empty };
        if (data.len < 0x88) return error.Corrupt;
        const offset = std.mem.readInt(i32, data[0x84..][0..4], .little);
        if (offset < 0) return self;
        const at: u64 = @as(u32, @bitCast(offset));
        const signed: i32 = @bitCast(try self.int(at));
        if (signed < 0) return error.Corrupt; // new TableInfo[-1]
        const n: u32 = @bitCast(signed);
        if (at + 4 + @as(u64, n) * 0x50 > data.len) return error.Corrupt;
        self.list = try arena.alloc(Table, n);
        var i: u32 = 0;
        while (i < n) : (i += 1) {
            const e = at + 4 + @as(u64, i) * 0x50;
            var name: [0x40]u8 = undefined;
            for (&name, 0..) |*c, k| c.* = self.byteAt(e + k) orelse return error.Corrupt;
            var len: usize = name.len;
            while (len > 0 and name[len - 1] == 0) len -= 1;
            self.list[i] = .{
                .name = try arena.dupe(u8, name[0..len]),
                .column_offset = try self.int(e + 0x40),
                .columns = try self.int(e + 0x48),
                .rows = try self.int(e + 0x4C),
            };
            const gop = try self.by_name.getOrPut(arena, self.list[i].name);
            if (gop.found_existing) return error.Corrupt;
            gop.value_ptr.* = i;
        }
        return self;
    }

    /// TableInfoArray.Length.
    pub fn count(self: *const Tables) u32 {
        return @intCast(self.list.len); // read() allocated at most a u32 count
    }

    /// GetTableIndex (Net:5115) on a hit: the table's index, after IndexTable (Corrupt when its
    /// cells do not fit the file or name a column twice). Null on a miss; the caller selects
    /// the last table (`count() - 1`), as upstream does.
    pub fn index(self: *Tables, name: []const u8) Error!?u32 {
        const i = self.by_name.get(name) orelse return null;
        const t = &self.list[i];
        if (t.walk == null) t.walk = try self.walkTable(t);
        t.indexed = true;
        return i;
    }

    /// A new TableInfos for the same file, as SetTableFs reads one (Net:4015): no table is
    /// indexed until GetTableIndex finds it again.
    pub fn forget(self: *Tables) void {
        for (self.list) |*t| t.indexed = false;
    }

    /// GetTableColumns (Net:5135): 0 for a bad table.
    pub fn columns(self: *const Tables, t: i32) u32 {
        return (self.table(t) orelse return 0).columns;
    }

    /// GetTableRows (Net:5146): 0 for a bad table.
    pub fn rows(self: *const Tables, t: i32) u32 {
        return (self.table(t) orelse return 0).rows;
    }

    /// GetTableLine (Net:5157): `row` when it is below the row count, cast to Int32; otherwise
    /// the last row, not found. A bad table is -1.
    pub fn line(self: *const Tables, t: i32, row: u32) Seek {
        const e = self.table(t) orelse return .{ .found = false, .row = -1 };
        if (row >= e.rows) return .{ .found = false, .row = @bitCast(e.rows -% 1) };
        return .{ .found = true, .row = @bitCast(row) };
    }

    /// SeekTable(string) (Net:5175): the first row whose cell in `column` equals `value`
    /// ignoring case.
    pub fn seekText(self: *Tables, t: i32, column: []const u8, value: []const u8) Error!Seek {
        const e = self.table(t) orelse return .{ .found = false, .row = -1 };
        const col = self.columnIndex(e, column) orelse return .{ .found = false, .row = -1 };
        const w = e.walk orelse return .{ .found = false, .row = -1 }; // indexed: walked
        const slots = w.text_seek orelse slots: {
            const slots = try self.arena.alloc(?NameMap, e.columns);
            @memset(slots, null);
            w.text_seek = slots;
            break :slots slots;
        };
        const map = slots[col] orelse built: {
            var map: NameMap = .empty;
            try map.ensureTotalCapacity(self.arena, seekReserve(w.entries));
            var r: u32 = 1;
            while (r < w.entries) : (r += 1) { // i < TableEntries.Length
                const cell = try self.cellText(w.cells[@as(usize, r) * e.columns + col]);
                const gop = try map.getOrPut(self.arena, cell);
                if (!gop.found_existing) {
                    gop.key_ptr.* = try self.arena.dupe(u8, cell);
                    gop.value_ptr.* = r - 1;
                }
            }
            slots[col] = map;
            break :built map;
        };
        if (map.get(value)) |row| return .{ .found = true, .row = @bitCast(row) };
        return .{ .found = false, .row = @bitCast(e.rows -% 1) };
    }

    /// SeekTable(EdValueType) (Net:5226): the first row whose cell in `column` reads as `value`,
    /// each cell `(EdValueType)StringToValue(cell)` (its low 32 bits; 0 when not a number).
    pub fn seekValue(self: *Tables, t: i32, column: []const u8, value: u32) Error!Seek {
        const e = self.table(t) orelse return .{ .found = false, .row = -1 };
        const col = self.columnIndex(e, column) orelse return .{ .found = false, .row = -1 };
        const w = e.walk orelse return .{ .found = false, .row = -1 };
        const slots = w.value_seek orelse slots: {
            const slots = try self.arena.alloc(?std.AutoHashMapUnmanaged(u32, u32), e.columns);
            @memset(slots, null);
            w.value_seek = slots;
            break :slots slots;
        };
        const map = slots[col] orelse built: {
            var map: std.AutoHashMapUnmanaged(u32, u32) = .empty;
            try map.ensureTotalCapacity(self.arena, seekReserve(w.entries));
            var r: u32 = 1;
            while (r < w.entries) : (r += 1) { // i < TableEntries.Length
                const cell = try self.cellText(w.cells[@as(usize, r) * e.columns + col]);
                const v: u32 = @truncate(@as(u64, @bitCast(numbers.stringToValue(cell).value)));
                const gop = try map.getOrPut(self.arena, v);
                if (!gop.found_existing) gop.value_ptr.* = r - 1;
            }
            slots[col] = map;
            break :built map;
        };
        if (map.get(value)) |row| return .{ .found = true, .row = @bitCast(row) };
        return .{ .found = false, .row = @bitCast(e.rows -% 1) };
    }

    /// GetTableEntry (Net:5289): checks the table, then the column, then the row (0 to
    /// Rows - 1), then reads the cell as GetTableString does.
    pub fn entry(self: *Tables, t: i32, row: i32, column: []const u8) Error!Entry {
        const e = self.table(t) orelse return .table_invalid;
        const col = self.columnIndex(e, column) orelse return .column_invalid;
        if (row < 0 or @as(u32, @bitCast(row)) >= e.rows) return .row_invalid;
        const w = e.walk orelse return .column_invalid; // indexed: walked
        const at = (@as(usize, @as(u32, @bitCast(row))) + 1) * e.columns + col;
        if (at >= w.cells.len) return .row_invalid; // row < rows: never
        return .{ .text = try self.cellText(w.cells[at]) };
    }

    /// TableInfoArray[t], null when `t` is outside it.
    fn table(self: *const Tables, t: i32) ?*Table {
        if (t < 0 or @as(u32, @bitCast(t)) >= self.list.len) return null;
        return &self.list[@as(u32, @bitCast(t))];
    }

    /// GetTableColumnIdx (Net:5279): through ColumnNameDict, which a table has only once
    /// IndexTable has run on it.
    fn columnIndex(self: *const Tables, e: *const Table, column: []const u8) ?u32 {
        _ = self;
        if (!e.indexed) return null;
        const w = e.walk orelse return null;
        return w.names.get(column);
    }

    /// IndexTable (Net:5065): every cell's offset, from the table's column offset on, row 0's
    /// cells the column names. A cell is read up to its zero byte or 1,024 bytes, whichever
    /// comes first; in the second case its zero byte is not read, and the next cell starts
    /// right after the 1,024th byte.
    /// `Rows + 1` wraps as upstream's UInt32 sum does: a row count of $FFFFFFFF walks no row at
    /// all, and the table is found with no column names. A larger array than .NET can allocate
    /// (Array.MaxLength) is upstream's exception, Corrupt here, as is a walk that takes the
    /// cells indexed in this file, over all its tables, past the file's length (README D33).
    fn walkTable(self: *Tables, t: *const Table) Error!*Walk {
        const entries = t.rows +% 1;
        if (entries > array_max_length) return error.Corrupt;
        const cells: u64 = @as(u64, entries) * t.columns;
        // Every cell takes at least one byte: more cells than bytes left is EndOfStream, found
        // before anything is allocated for them.
        const room: u64 = if (t.column_offset < self.data.len) self.data.len - t.column_offset else 0;
        if (cells > room) return error.Corrupt;
        // README D33 (a bound upstream lacks): tables that do not overlap hold no more cells, all
        // told, than the file has bytes. Tables that overlap could otherwise make this file's
        // indexes (number of tables) x its size; past the file's length the walk is Corrupt too.
        if (self.cells_indexed + cells > self.data.len) return error.Corrupt;
        self.cells_indexed += cells;
        const w = try self.arena.create(Walk);
        w.* = .{
            .entries = entries,
            .cells = try self.arena.alloc(u32, @intCast(cells)), // cells <= data.len
            .names = .empty,
        };
        var pos: u64 = t.column_offset;
        for (w.cells, 0..) |*c, k| {
            c.* = std.math.cast(u32, pos) orelse return error.Corrupt;
            const len = self.cellLen(pos) orelse return error.Corrupt;
            if (k < t.columns) {
                const name = try self.cellText(c.*);
                const gop = try w.names.getOrPut(self.arena, name);
                if (gop.found_existing) return error.Corrupt;
                gop.key_ptr.* = try self.arena.dupe(u8, name);
                gop.value_ptr.* = @intCast(k); // k < columns, a u32
            }
            pos += len + @intFromBool(len < cell_size);
        }
        return w;
    }

    /// GetTableString (Net:5101): the cell at `at`, decoded into the item buffer.
    fn cellText(self: *Tables, at: u32) Error![]const u8 {
        const len = self.cellLen(at) orelse return error.Corrupt;
        for (self.item[0..len], 0..) |*c, k| c.* = self.byteAt(@as(u64, at) + k) orelse return error.Corrupt;
        return self.item[0..len];
    }

    /// The bytes before the cell's zero byte, at most 1,024; null when the file ends first.
    fn cellLen(self: *const Tables, at: u64) ?usize {
        var l: usize = 0;
        while (l < cell_size) : (l += 1) {
            if ((self.byteAt(at + l) orelse return null) == 0) return l;
        }
        return cell_size;
    }

    /// The decoded byte at `at`, null past the end.
    fn byteAt(self: *const Tables, at: u64) ?u8 {
        if (at >= self.data.len) return null;
        return self.data[@intCast(at)] ^ xor;
    }

    /// The XORed int32 at `at` as a uint, Corrupt past the end (ReadAndDecryptBytes).
    fn int(self: *const Tables, at: u64) Error!u32 {
        var buf: [4]u8 = undefined;
        for (&buf, 0..) |*c, k| c.* = self.byteAt(at + k) orelse return error.Corrupt;
        return std.mem.readInt(u32, &buf, .little);
    }
};

const testing = std.testing;
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;

/// Where the table list starts: the plain int32 at 0x84 of a built file.
fn listAt(data: []const u8) usize {
    return @intCast(std.mem.readInt(i32, data[0x84..][0..4], .little));
}

/// Where table `i`'s 0x50-byte entry starts.
fn entryAt(data: []const u8, i: usize) usize {
    return listAt(data) + 4 + i * 0x50;
}

/// Writes `v` XORed at `at`, as the table list holds its fields.
fn putXor(data: []u8, at: usize, v: u32) void {
    var buf: [4]u8 = undefined;
    std.mem.writeInt(u32, &buf, v, .little);
    for (buf, data[at..][0..4]) |b, *d| d.* = b ^ xor;
}

/// `data` with `tail` appended XORed, and the offset `tail` starts at.
fn withTail(a: Allocator, data: []const u8, tail: []const u8) !struct { []u8, u32 } {
    const out = try a.alloc(u8, data.len + tail.len);
    @memcpy(out[0..data.len], data);
    for (tail, out[data.len..]) |b, *d| d.* = b ^ xor;
    return .{ out, @intCast(data.len) };
}

fn text(e: Entry) ![]const u8 {
    return switch (e) {
        .text => |s| s,
        else => error.TestUnexpectedResult,
    };
}

test "read: the table list at 0x84; an offset of -1 is no tables; names are found in any case" {
    // ReadAllTables (Net:4992): the plain offset at 0x84, then an XORed count and 0x50-byte
    // entries; the dictionary key is the name upper-cased (Windows-1252: "Ärger" is C4 72 67 65 72).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.job("A", "", null).table("Codes", &.{ &.{ "C", "T" }, &.{ "1", "one" } }).table("Ärger", &.{&.{"X"}}).build();
    var t = try Tables.read(a, data);
    try testing.expectEqual(2, t.count());
    try testing.expectEqual(0, (try t.index("codes")).?);
    try testing.expectEqual(0, (try t.index("CODES")).?);
    try testing.expectEqual(1, (try t.index("\xE4RGER")).?);
    try testing.expectEqual(null, try t.index("Code"));
    try testing.expectEqual(2, t.columns(0));
    try testing.expectEqual(1, t.rows(0));
    try testing.expectEqual(0, t.rows(1));

    std.mem.writeInt(i32, data[0x84..][0..4], -1, .little);
    var none = try Tables.read(a, data);
    try testing.expectEqual(0, none.count());
    try testing.expectEqual(null, try none.index("Codes"));
}

test "index is lazy: a table never selected is never walked" {
    // IndexTable (Net:5065) runs from GetTableIndex on a hit only. Bad's cells lie past the end
    // of the file: nothing notices until it is selected.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.table("Good", &.{ &.{"A"}, &.{"1"} }).table("Bad", &.{ &.{"A"}, &.{"1"} }).build();
    putXor(data, entryAt(data, 1) + 0x40, @intCast(data.len + 100));
    var t = try Tables.read(a, data);
    try testing.expectEqual(0, (try t.index("Good")).?);
    try testing.expect(t.list[0].walk != null);
    try testing.expect(t.list[1].walk == null);
    // The header's own fields need no walk.
    try testing.expectEqual(1, t.columns(1));
    try testing.expectEqual(1, t.rows(1));
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, t.line(1, 0));
    try testing.expectError(error.Corrupt, t.index("bad"));
}

test "row 0 is the column names, upper-cased; a cell is cut at 1,024 bytes as the item buffer cuts it" {
    // IndexTable (Net:5065) reads each cell into the 1,024-byte _tableItemBuffer up to its zero
    // byte: a longer cell stops at 1,024 bytes with its zero unread, so the next cell starts
    // inside it. Here row 1's first cell is 1,500 bytes: "code" gets 1,024 of them, "text" the
    // other 476, and every cell after moves one place on ("b1" lands in row 2's "code").
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const long = "x" ** 1500;
    const data = b.table("T", &.{ &.{ "code", "\xc3\xb6l" }, &.{ long, "b1" }, &.{ "a2", "b2" } }).build();
    var t = try Tables.read(a, data);
    _ = try t.index("t");
    try testing.expectEqualStrings("x" ** cell_size, try text(try t.entry(0, 0, "CODE")));
    try testing.expectEqualStrings("x" ** 476, try text(try t.entry(0, 0, "\xD6L")));
    try testing.expectEqualStrings("b1", try text(try t.entry(0, 1, "Code")));
    try testing.expectEqualStrings("a2", try text(try t.entry(0, 1, "\xF6l")));
    try testing.expectEqual(Entry.column_invalid, try t.entry(0, 0, "code "));
    try testing.expectEqual(Entry.row_invalid, try t.entry(0, 2, "code"));
    try testing.expectEqual(Entry.row_invalid, try t.entry(0, -1, "code"));
    try testing.expectEqual(Entry.table_invalid, try t.entry(1, 0, "code"));
    try testing.expectEqual(Entry.table_invalid, try t.entry(-1, 0, "code"));
}

test "seekText: the first matching row wins; a miss selects the last row and is not found" {
    // SeekTable (Net:5175): the column's cells upper-cased into a dictionary on first use, the
    // first row of a text kept. A miss is (Int32)(Rows - 1): -1 for a table with no rows. A
    // column the table does not have, or a table never indexed (no column names yet, Net:5279),
    // is -1.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.table("T", &.{ &.{ "K", "V" }, &.{ "abc", "1" }, &.{ "ABC", "2" }, &.{ "x", "3" } })
        .table("Empty", &.{&.{"K"}}).table("Never", &.{ &.{"K"}, &.{"abc"} }).build();
    var t = try Tables.read(a, data);
    _ = try t.index("T");
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, try t.seekText(0, "k", "Abc"));
    try testing.expectEqual(Seek{ .found = true, .row = 2 }, try t.seekText(0, "K", "X"));
    try testing.expectEqual(Seek{ .found = true, .row = 1 }, try t.seekText(0, "V", "2"));
    try testing.expectEqual(Seek{ .found = false, .row = 2 }, try t.seekText(0, "K", "nope"));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(0, "Z", "abc"));
    _ = try t.index("Empty");
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(1, "K", "abc"));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(2, "K", "abc"));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(3, "K", "abc"));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(-1, "K", "abc"));
    // Forgotten (a new TableInfos, as SetTableFs reads one): indexed again only by index().
    t.forget();
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(0, "K", "abc"));
    _ = try t.index("t");
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, try t.seekText(0, "K", "abc"));
}

test "seekValue compares numbers: 0x10 finds a cell that reads 16" {
    // SeekTable(value) (Net:5226): each cell is (EdValueType)StringToValue(cell), the first row
    // of a value kept. "zz" is not a number: 0. A value above 32 bits keeps its low 32.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.table("N", &.{ &.{ "V", "T" }, &.{ "zz", "zero" }, &.{ "16", "sixteen" }, &.{ "0x10", "hex" }, &.{ "0x123456789", "wide" } }).build();
    var t = try Tables.read(a, data);
    _ = try t.index("N");
    try testing.expectEqual(Seek{ .found = true, .row = 1 }, try t.seekValue(0, "V", 0x10));
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, try t.seekValue(0, "v", 0));
    try testing.expectEqual(Seek{ .found = true, .row = 3 }, try t.seekValue(0, "V", 0x23456789));
    try testing.expectEqual(Seek{ .found = false, .row = 3 }, try t.seekValue(0, "V", 7));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekValue(0, "W", 16));
}

test "seeks in a large table: the first row of each text and of each value, as a scan of the rows finds it" {
    // 3,000 rows whose key repeats every 1,000: the dictionaries hold many entries, and the
    // first row of a key must win whatever room they were made with.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const n = 3000;
    const cells = try a.alloc([]const []const u8, n + 1);
    cells[0] = &.{ "K", "N" };
    for (cells[1..], 0..) |*row, i| {
        const r = try a.alloc([]const u8, 2);
        r[0] = try std.fmt.allocPrint(a, "key{d}", .{i % 1000});
        r[1] = try std.fmt.allocPrint(a, "0x{X}", .{(i * 7) % 1500});
        row.* = r;
    }
    var b: SgbdBuilder = .init(a);
    var t = try Tables.read(a, b.table("T", cells).build());
    _ = try t.index("T");
    for (0..1000) |k| {
        const key = try std.fmt.allocPrint(a, "KEY{d}", .{k});
        try testing.expectEqual(Seek{ .found = true, .row = @intCast(k) }, try t.seekText(0, "K", key));
    }
    try testing.expectEqual(Seek{ .found = false, .row = n - 1 }, try t.seekText(0, "K", "key1000"));
    for (0..1500) |v| {
        // The first i with (i * 7) % 1500 == v.
        const first: i32 = for (0..n) |i| {
            if ((i * 7) % 1500 == v) break @intCast(i);
        } else unreachable;
        try testing.expectEqual(Seek{ .found = true, .row = first }, try t.seekValue(0, "N", @intCast(v)));
    }
    try testing.expectEqual(Seek{ .found = false, .row = n - 1 }, try t.seekValue(0, "N", 1500));
}

test "a seek's dictionary is given room for the table's rows only up to seek_reserve_rows" {
    // 200,000 rows of one text: a dictionary of one entry. Room for every row would be several
    // megabytes for it; the room given first is capped, so a file of many equal cells costs a
    // seek a bounded amount beyond its entries.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const n = 200_000;
    const cells = try a.alloc([]const []const u8, n + 1);
    cells[0] = &.{"K"};
    for (cells[1..]) |*row| row.* = &.{"7"};
    var b: SgbdBuilder = .init(a);
    const data = b.table("T", cells).build();
    var counting = std.testing.FailingAllocator.init(a, .{});
    var t = try Tables.read(counting.allocator(), data);
    _ = try t.index("T");
    const walked = counting.allocated_bytes;
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, try t.seekText(0, "K", "7"));
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, try t.seekValue(0, "K", 7));
    try testing.expectEqual(Seek{ .found = false, .row = n - 1 }, try t.seekValue(0, "K", 8));
    try testing.expect(n > seek_reserve_rows);
    try testing.expect(counting.allocated_bytes - walked < 5 * 1024 * 1024);
}

test "line: a row at or past the row count selects the last row and is not found" {
    // GetTableLine (Net:5157): (Int32)(Rows - 1) on a miss, -1 for a table with no rows; a bad
    // table is -1. No walk is needed.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.table("T", &.{ &.{"K"}, &.{"a"}, &.{"b"}, &.{"c"} }).table("E", &.{&.{"K"}}).build();
    var t = try Tables.read(a, data);
    try testing.expectEqual(Seek{ .found = true, .row = 0 }, t.line(0, 0));
    try testing.expectEqual(Seek{ .found = true, .row = 2 }, t.line(0, 2));
    try testing.expectEqual(Seek{ .found = false, .row = 2 }, t.line(0, 3));
    try testing.expectEqual(Seek{ .found = false, .row = 2 }, t.line(0, 0xFFFFFFFF));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, t.line(1, 0));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, t.line(2, 0));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, t.line(-1, 0));
    // A row count past Int32: the row is the uint cast to Int32, negative, and still "found".
    putXor(data, entryAt(data, 1) + 0x4C, 0xFFFFFFFF);
    var huge = try Tables.read(a, data);
    try testing.expectEqual(Seek{ .found = true, .row = std.math.minInt(i32) }, huge.line(1, 0x80000000));
    try testing.expectEqual(Seek{ .found = false, .row = -2 }, huge.line(1, 0xFFFFFFFF));
}

test "tables: a header, a row or a cell that runs past the file is a failure, never a read outside it" {
    // Review Focus 1. Upstream's reads past the end throw EndOfStreamException; a negative
    // table count is `new TableInfo[-1]`'s OverflowException; a name twice is Dictionary.Add's
    // ArgumentException. Each is Corrupt here, and nothing is read outside the file.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const good = b.table("T", &.{ &.{ "A", "B" }, &.{ "1", "2" } }).build();
    const fresh = struct {
        fn copy(al: Allocator, d: []const u8) ![]u8 {
            return al.dupe(u8, d);
        }
    };

    // The header: a file that ends before 0x88, a list offset past the end, a count that does
    // not fit, a count of -1, two tables of one name.
    try testing.expectError(error.Corrupt, Tables.read(a, good[0..0x86]));
    var d = try fresh.copy(a, good);
    std.mem.writeInt(i32, d[0x84..][0..4], @intCast(d.len), .little);
    try testing.expectError(error.Corrupt, Tables.read(a, d));
    std.mem.writeInt(i32, d[0x84..][0..4], @intCast(d.len - 2), .little);
    try testing.expectError(error.Corrupt, Tables.read(a, d));
    d = try fresh.copy(a, good);
    putXor(d, listAt(d), 0x7FFFFFFF);
    try testing.expectError(error.Corrupt, Tables.read(a, d));
    putXor(d, listAt(d), 0xFFFFFFFF);
    try testing.expectError(error.Corrupt, Tables.read(a, d));
    var b2: SgbdBuilder = .init(a);
    try testing.expectError(error.Corrupt, Tables.read(a, b2.table("Twice", &.{&.{"A"}}).table("TWICE", &.{&.{"A"}}).build()));

    // The rows: a column or row count whose cells cannot fit (each cell takes a byte: the
    // file's length bounds them), a column offset past the end, Rows + 1 past .NET's largest
    // array (0x7FFFFFC7 and $FFFFFFFE: 0x7FFFFFC8 and $FFFFFFFF entries), two columns of one
    // name. A row count of $FFFFFFFF is not here: Rows + 1 wraps to 0 (the quirk test below).
    for ([_]struct { at: usize, v: u32 }{
        .{ .at = 0x48, .v = 0xFFFF },
        .{ .at = 0x48, .v = 0xFFFFFFFF },
        .{ .at = 0x4C, .v = 0xFFFF },
        .{ .at = 0x40, .v = 0xFFFFFFFF },
        .{ .at = 0x4C, .v = 0x7FFFFFC6 },
        .{ .at = 0x4C, .v = 0x7FFFFFC7 },
        .{ .at = 0x4C, .v = 0xFFFFFFFE },
    }) |c| {
        d = try fresh.copy(a, good);
        putXor(d, entryAt(d, 0) + c.at, c.v);
        var t = try Tables.read(a, d);
        try testing.expectError(error.Corrupt, t.index("T"));
        try testing.expect(t.list[0].walk == null);
    }
    var b3: SgbdBuilder = .init(a);
    var dup = try Tables.read(a, b3.table("T", &.{ &.{ "a", "A" }, &.{ "1", "2" } }).build());
    try testing.expectError(error.Corrupt, dup.index("T"));

    // A cell: one with no zero byte before the end of the file; one longer than 1,024 bytes
    // whose rest runs to the end. With one column, the long cell is cut and nothing more is read.
    const short, const short_at = try withTail(a, good, "abc");
    putXor(short, entryAt(short, 0) + 0x40, short_at);
    putXor(short, entryAt(short, 0) + 0x48, 1);
    putXor(short, entryAt(short, 0) + 0x4C, 0);
    var t1 = try Tables.read(a, short);
    try testing.expectError(error.Corrupt, t1.index("T"));
    const long, const long_at = try withTail(a, good, "y" ** 1500);
    putXor(long, entryAt(long, 0) + 0x40, long_at);
    putXor(long, entryAt(long, 0) + 0x48, 2);
    putXor(long, entryAt(long, 0) + 0x4C, 0);
    var t2 = try Tables.read(a, long);
    try testing.expectError(error.Corrupt, t2.index("T"));
    putXor(long, entryAt(long, 0) + 0x48, 1);
    var t3 = try Tables.read(a, long);
    try testing.expectEqual(0, (try t3.index("T")).?);
    try testing.expectEqual(Entry.row_invalid, try t3.entry(0, 0, "Y" ** cell_size));
}

test "quirk: a row count of $FFFFFFFF wraps Rows + 1 to 0: the table is found, with no rows walked and no columns" {
    // IndexTable (Net:5072): `new EdValueType[tableInfo.Rows + 1][]` and `j < tableInfo.Rows + 1`
    // are UInt32 sums, unchecked (EdiabasLib builds without overflow checks): 0. Nothing is read,
    // not even the column names, wherever the cells would lie; GetTableIndex says found. Every
    // column lookup then misses (GetTableColumnIdx, Net:5279), while the header's own counts
    // stand: GetTableRows is $FFFFFFFF, GetTableLine compares with it.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.table("W", &.{ &.{"K"}, &.{"a"} }).build();
    putXor(data, entryAt(data, 0) + 0x4C, 0xFFFFFFFF);
    putXor(data, entryAt(data, 0) + 0x40, 0xFFFFFFFF); // the cells "past the end": never read
    var t = try Tables.read(a, data);
    try testing.expectEqual(0, (try t.index("W")).?);
    try testing.expectEqual(0, t.list[0].walk.?.entries);
    try testing.expectEqual(0, t.list[0].walk.?.cells.len);
    try testing.expectEqual(1, t.columns(0));
    try testing.expectEqual(0xFFFFFFFF, t.rows(0));
    try testing.expectEqual(Entry.column_invalid, try t.entry(0, 0, "K"));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekText(0, "K", "a"));
    try testing.expectEqual(Seek{ .found = false, .row = -1 }, try t.seekValue(0, "K", 0));
    try testing.expectEqual(Seek{ .found = true, .row = 5 }, t.line(0, 5));
    try testing.expectEqual(Seek{ .found = false, .row = -2 }, t.line(0, 0xFFFFFFFF));
}

test "a column count at its edges: 0 reads nothing, wherever the cells lie; $FFFFFFFF cannot fit" {
    // IndexTable (Net:5065) with Columns 0: each row is `new EdValueType[0]` and no cell is read,
    // so a column offset past the end is never read; the table is found with no columns.
    // Columns $FFFFFFFF: `new EdValueType[Columns]` is past Array.MaxLength, and its cells could
    // not fit the file anyway: Corrupt (the corrupt-file test above).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const data = b.table("Z", &.{ &.{"K"}, &.{"a"}, &.{"b"} }).build();
    putXor(data, entryAt(data, 0) + 0x48, 0);
    putXor(data, entryAt(data, 0) + 0x40, 0xFFFFFFFF);
    var t = try Tables.read(a, data);
    try testing.expectEqual(0, (try t.index("Z")).?);
    try testing.expectEqual(3, t.list[0].walk.?.entries);
    try testing.expectEqual(0, t.columns(0));
    try testing.expectEqual(Entry.column_invalid, try t.entry(0, 0, "K"));
    try testing.expectEqual(Seek{ .found = true, .row = 1 }, t.line(0, 1));
}

test "upstream's test SGBDs: every table reads and walks, and each cell is what describe reads" {
    // The run-time reader against the describe-time one (sgbd.zig) on real files: the same
    // tables, column names and cells (none of these cells reaches 1,024 bytes).
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var dir = try @import("../testing/ecu.zig").openTestEcu(io);
    defer dir.close(io);
    const sgbd = @import("../sgbd.zig");
    var walked: usize = 0;
    var it = dir.iterate();
    while (try it.next(io)) |e| {
        if (!std.mem.endsWith(u8, e.name, ".prg") and !std.mem.endsWith(u8, e.name, ".grp")) continue;
        const data = try dir.readFileAlloc(io, e.name, a, .limited(sgbd.max_file_bytes));
        var t = try Tables.read(a, data);
        var diag: sgbd.Diagnostic = .{};
        const f = try sgbd.parse(a, data, &diag);
        try testing.expectEqual(f.table_index.len, t.count());
        for (t.list, 0..) |tab, i| {
            try testing.expectEqual(i, (try t.index(tab.name)).?);
            const want = (try f.table(a, try win1252.decodeAlloc(a, tab.name), &diag)).?;
            try testing.expectEqual(want.columns.len, tab.columns);
            try testing.expectEqual(want.rows.len, tab.rows);
            const ti: i32 = @intCast(i);
            for (want.rows, 0..) |row, r| {
                for (want.columns, row) |col, cell| {
                    const got = switch (try t.entry(ti, @intCast(r), try win1252Encode(a, col))) {
                        .text => |s| try win1252.decodeAlloc(a, s),
                        else => return error.TestUnexpectedResult,
                    };
                    try testing.expectEqualStrings(cell, got);
                }
            }
            walked += 1;
        }
    }
    try testing.expect(walked > 0);
}

/// UTF-8 to Windows-1252 bytes, for names describe gives as UTF-8.
fn win1252Encode(a: Allocator, utf8: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    var view = try std.unicode.Utf8View.init(utf8);
    var it = view.iterator();
    while (it.nextCodepoint()) |cp| {
        const b: u8 = for (0..256) |i| {
            if (win1252.decodeByte(@intCast(i)) == cp) break @intCast(i);
        } else return error.TestUnexpectedResult;
        try out.append(a, b);
    }
    return out.items;
}
