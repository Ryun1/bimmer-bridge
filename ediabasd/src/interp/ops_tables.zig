//! The table opcodes (tabset tabseek tabget tabline tabseeku tabsetex tabcols tabrows), each a
//! 1:1 port of its EdOperations.cs function, quirks included, named in its doc comment. They
//! read tables.zig's Tables through a Cache and keep the job's table selection (ediabas._tableFs,
//! _tableIndex, _tableRowIndex) in a tables.Selection; the JobHost owns both and hands them in.
//!
//! Which file a lookup reads is GetTableFs (EdiabasNet.cs:4003): the selected table file, else
//! the SGBD. A job that runs from a used file (_sgbdBaseFs, Net:5678) looks in that file first
//! (tabset). tabsetex opens another file of the Ecu folder by name.
//!
//! Upstream reads a table file's list again each time it selects the file (SetTableFs, :4012);
//! the Cache reads each file once and `forget`s its indexes instead, which answers the same
//! (the walk and the seek dictionaries depend only on the file's bytes) without memory growing
//! in a loop. Error.Corrupt from tables.zig fails the job, as upstream's exception does, except
//! inside tabsetex's try, where it is SYS-0002.

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const container = @import("container.zig");
const errors = @import("errors.zig");
const tables = @import("tables.zig");
const run = @import("run.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;
const Allocator = std.mem.Allocator;

/// The engine's parts these opcodes use: the program and the job running (is it from a used
/// file), the Ecu folder (tabsetex), the tables read so far, and the job's selection.
pub const Ctx = struct {
    program: *const container.Program,
    job: *const container.Job,
    loader: container.Loader,
    cache: *Cache,
    selection: *tables.Selection,
};

/// The tables of every file the opcodes have read: the program's files and tabsetex's. One per
/// open SGBD; it lives in the open SGBD's memory (the engine's sgbd_arena, reset at the next
/// open), and so does every Tables it reads: each file's tables are read once per open, and an
/// index once built is kept (the count README D33 bounds is per file, per open).
pub const Cache = struct {
    arena: Allocator,
    /// The program's files, by unit: [0], the SGBD's, read by init as OpenSgbdFs reads them
    /// (Net:3946); a used file's on the first tabset of a job that runs from it.
    units: []Unit,
    /// tabsetex's files, in the order they were first found.
    others: std.ArrayList(Other) = .empty,
    /// Room the file name tabsetex asks for is built in.
    name: std.ArrayList(u8) = .empty,

    const Unit = union(enum) { unread, corrupt, read: tables.Tables };
    const Other = struct {
        /// The name tabsetex was given (without .prg or .grp), matched again without case.
        stem: []const u8,
        /// Found but not readable (two files differ only by case, or too large): SYS-0002.
        unreadable: bool,
        /// Null when ReadAllTables failed on it.
        tables: ?tables.Tables,
    };

    /// Reads the SGBD's table list. Corrupt fails the open, as ReadAllTables' exception fails
    /// OpenSgbdFs.
    pub fn init(arena: Allocator, program: *const container.Program) tables.Error!Cache {
        const units = try arena.alloc(Unit, program.units.len);
        @memset(units, .unread);
        if (units.len > 0) units[0] = .{ .read = try tables.Tables.read(arena, program.units[0].data) };
        return .{ .arena = arena, .units = units };
    }

    /// Unit `u`'s tables, read on first use.
    fn unit(self: *Cache, program: *const container.Program, u: u16) tables.Error!*tables.Tables {
        if (u >= self.units.len or u >= program.units.len) return error.Corrupt;
        switch (self.units[u]) {
            .read => |*t| return t,
            .corrupt => return error.Corrupt,
            .unread => {
                const t = tables.Tables.read(self.arena, program.units[u].data) catch |e| {
                    if (e == error.Corrupt) self.units[u] = .corrupt;
                    return e;
                };
                self.units[u] = .{ .read = t };
                return &self.units[u].read;
            },
        }
    }

    const Found = union(enum) { missing, unreadable, file: u32 };

    /// tabsetex's file `stem`: `stem.prg`, else `stem.grp` (Ops:2580), each found once.
    fn other(self: *Cache, loader: container.Loader, stem: []const u8) error{ OutOfMemory, Canceled }!Found {
        for (self.others.items, 0..) |o, i| {
            if (!std.ascii.eqlIgnoreCase(o.stem, stem)) continue;
            if (o.unreadable) return .unreadable;
            return .{ .file = std.math.cast(u32, i) orelse return error.OutOfMemory };
        }
        const index = std.math.cast(u32, self.others.items.len) orelse return error.OutOfMemory;
        const data = self.load(loader, stem, ".prg") catch |e| switch (e) {
            error.FileNotFound => self.load(loader, stem, ".grp") catch |e2| switch (e2) {
                error.FileNotFound => return .missing,
                error.OutOfMemory, error.Canceled => |fatal| return fatal,
                error.NotSgbd, error.Ambiguous => null,
            },
            error.OutOfMemory, error.Canceled => |fatal| return fatal,
            error.NotSgbd, error.Ambiguous => null,
        };
        const read: ?tables.Tables = if (data) |d| tables.Tables.read(self.arena, d) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.Corrupt => null,
        } else null;
        try self.others.append(self.arena, .{ .stem = try self.arena.dupe(u8, stem), .unreadable = data == null, .tables = read });
        return if (data == null) .unreadable else .{ .file = index };
    }

    /// `stem` and `ext` built in one buffer the Cache reuses, so a tabsetex of a missing file
    /// in a loop (SYS-0002 masked) does not grow the arena.
    fn load(self: *Cache, loader: container.Loader, stem: []const u8, ext: []const u8) container.Error![]const u8 {
        self.name.clearRetainingCapacity();
        try self.name.appendSlice(self.arena, stem);
        try self.name.appendSlice(self.arena, ext);
        return loader.loadFn(loader.ctx, self.arena, self.name.items);
    }
};

pub const mnemonics = [_][]const u8{ "tabset", "tabseek", "tabget", "tabline", "tabseeku", "tabsetex", "tabcols", "tabrows" };

const Fn = *const fn (ctx: Ctx, m: *Machine, ins: *const Instruction) run.HostError!void;
const handlers = [mnemonics.len]Fn{ tabset, tabseek, tabget, tabline, tabseeku, tabsetex, tabcols, tabrows };

/// Runs `op` if it is one of `mnemonics`; any other opcode is NotPorted. Canceled comes only from
/// tabsetex (a cancel inside the file's lookup or read, handed on: the run loop ends the job as
/// cancelled).
pub fn exec(ctx: Ctx, m: *Machine, op: *const run.Opcode, ins: *const Instruction) run.HostError!void {
    inline for (mnemonics, handlers) |name, h| {
        if (std.mem.eql(u8, op.mnemonic, name)) return h(ctx, m, ins);
    }
    return error.NotPorted;
}

/// The failures of a table that lies about itself (tables.Error.Corrupt): upstream's
/// EndOfStreamException, OverflowException or ArgumentException.
pub const list_message = "ReadAllTables: the table list does not fit the file, or names a table twice";
pub const walk_message = "IndexTable: the table's cells do not fit the file, or name a column twice";

fn failed(m: *Machine, e: tables.Error, comptime message: []const u8) OpError {
    return switch (e) {
        error.OutOfMemory => error.OutOfMemory,
        error.Corrupt => m.fail(message),
    };
}

/// GetTableFs (Net:4003) and GetTableInfos (:4018): the selected table file's tables, else the
/// SGBD's. Null: a tabsetex file whose list could not be read (_tableInfosExt null).
fn current(ctx: Ctx) ?*tables.Tables {
    const f = ctx.selection.file orelse return unitTables(ctx, 0);
    return switch (f) {
        .unit => |u| unitTables(ctx, u),
        .other => |o| if (o < ctx.cache.others.items.len) (if (ctx.cache.others.items[o].tables) |*t| t else null) else null,
    };
}

fn unitTables(ctx: Ctx, u: u16) ?*tables.Tables {
    if (u >= ctx.cache.units.len) return null;
    return switch (ctx.cache.units[u]) {
        .read => |*t| t,
        .unread, .corrupt => null,
    };
}

const Index = struct { index: i32, found: bool };

/// GetTableIndex (Net:5115): a hit indexes the table; a miss is the last table (-1 when there
/// is none); no tables at all is 0, not found.
fn tableIndex(m: *Machine, t: ?*tables.Tables, name: []const u8) OpError!Index {
    const tt = t orelse return .{ .index = 0, .found = false };
    const i = tt.index(name) catch |e| return failed(m, e, walk_message);
    if (i) |hit| return .{ .index = @bitCast(hit), .found = true };
    return .{ .index = @as(i32, @bitCast(tt.count())) -% 1, .found = false };
}

/// The end of tabset and tabsetex: BIP-0010 on a miss (raised before the selection changes when
/// unmasked), then the table; its row is kept when the index is the one selected before,
/// whatever file that was in, and is -1 otherwise.
fn select(ctx: Ctx, m: *Machine, r: Index, last: tables.Selection) OpError!void {
    if (!r.found) try m.setError(errors.bip_0010);
    ctx.selection.table = r.index;
    ctx.selection.row = if (r.index == last.table) last.row else -1;
}

/// OpTabset (EdOperations.cs:2537): CloseTableFs; in a job from a used file, that file becomes
/// the table file (its list read anew: `forget`) and is searched first, then, on a miss,
/// CloseTableFs again and the SGBD (arg 0's string read again). A miss in the end is BIP-0010
/// and selects the last table without indexing it (a seek in it finds no column unless an
/// earlier hit indexed it).
pub fn tabset(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    const last = ctx.selection.*;
    ctx.selection.close();
    const base = ctx.job.unit != 0;
    if (base) {
        ctx.selection.file = .{ .unit = ctx.job.unit };
        const t = ctx.cache.unit(ctx.program, ctx.job.unit) catch |e| return failed(m, e, list_message);
        t.forget();
    }
    var r = try tableIndex(m, current(ctx), try ins.a0.string(m));
    if (!r.found and base) {
        ctx.selection.close();
        r = try tableIndex(m, current(ctx), try ins.a0.string(m));
    }
    return select(ctx, m, r, last);
}

/// OpTabsetex (EdOperations.cs:2570): arg 1 names a file of the Ecu folder (`name.prg`, else
/// `name.grp`); neither is SYS-0002 with the selection untouched. A file found is opened inside
/// a try: CloseTableFs, then SetTableFs, whose ReadAllTables failing leaves the file selected
/// with no tables, then SYS-0002. Then, and with an empty name straight away, arg 0's table in
/// the table file, as tabset selects it. A name the folder cannot hold (not letters, digits, `_`
/// and `-`, or a path) is never found (README D20). A cancel delivered inside the lookup or the read
/// is handed on as Canceled, the selection untouched and nothing cached (ruling R-fopencancel).
pub fn tabsetex(ctx: Ctx, m: *Machine, ins: *const Instruction) run.HostError!void {
    const last = ctx.selection.*;
    const name = try ins.a1.string(m);
    if (name.len > 0) {
        switch (try ctx.cache.other(ctx.loader, name)) {
            .missing => return m.setError(errors.sys_0002),
            .unreadable => {
                ctx.selection.close();
                return m.setError(errors.sys_0002);
            },
            .file => |i| {
                ctx.selection.close();
                ctx.selection.file = .{ .other = i };
                const t = if (ctx.cache.others.items[i].tables) |*t| t else return m.setError(errors.sys_0002);
                t.forget();
            },
        }
    }
    const r = try tableIndex(m, current(ctx), try ins.a0.string(m));
    return select(ctx, m, r, last);
}

/// OpTabseek (EdOperations.cs:2499): no table is BIP-0010. The first row whose cell in arg 0's
/// column is arg 1's string, ignoring case; a row below 0 (a bad column, or a miss in a table
/// of no rows) is BIP-0010 with the row as it was; otherwise the row, and Zero = !found.
pub fn tabseek(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.selection.table < 0) return m.setError(errors.bip_0010);
    const column = try ins.a0.string(m);
    const value = try ins.a1.string(m);
    const s: tables.Seek = if (current(ctx)) |t|
        t.seekText(ctx.selection.table, column, value) catch |e| return failed(m, e, walk_message)
    else
        .{ .found = false, .row = -1 };
    return seekEnd(ctx, m, s);
}

/// OpTabseeku (EdOperations.cs:2518): as tabseek, arg 1 a number (GetValueData()) and each cell
/// read as one.
pub fn tabseeku(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.selection.table < 0) return m.setError(errors.bip_0010);
    const column = try ins.a0.string(m);
    const value = try ins.a1.value(m);
    const s: tables.Seek = if (current(ctx)) |t|
        t.seekValue(ctx.selection.table, column, value) catch |e| return failed(m, e, walk_message)
    else
        .{ .found = false, .row = -1 };
    return seekEnd(ctx, m, s);
}

fn seekEnd(ctx: Ctx, m: *Machine, s: tables.Seek) OpError!void {
    if (s.row < 0) return m.setError(errors.bip_0010);
    ctx.selection.row = s.row;
    m.flags.zero = !s.found;
}

/// OpTabline (EdOperations.cs:2467): no table is BIP-0010. Row arg 0 (GetValueData()); one at
/// or past the row count selects the last row. A row below 0 is BIP-0010, and when that is
/// masked the opcode goes on: the row becomes it all the same, and Zero = !found.
pub fn tabline(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.selection.table < 0) return m.setError(errors.bip_0010);
    const row = try ins.a0.value(m);
    const s: tables.Seek = if (current(ctx)) |t| t.line(ctx.selection.table, row) else .{ .found = false, .row = -1 };
    if (s.row < 0) try m.setError(errors.bip_0010);
    ctx.selection.row = s.row;
    m.flags.zero = !s.found;
}

/// OpTabget (EdOperations.cs:2442): no table is BIP-0010. The cell of the selected row in arg 1's
/// column into arg 0 (SetStringData). No cell: with the row below 0 and the column not invalid,
/// arg 0 is set empty and no error is raised (upstream's own note: EDIABAS returns garbage);
/// otherwise BIP-0010.
pub fn tabget(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.selection.table < 0) return m.setError(errors.bip_0010);
    const column = try ins.a1.string(m);
    const e: tables.Entry = if (current(ctx)) |t|
        t.entry(ctx.selection.table, ctx.selection.row, column) catch |err| return failed(m, err, walk_message)
    else
        .table_invalid;
    switch (e) {
        .text => |s| return ins.a0.setString(m, s),
        .column_invalid => return m.setError(errors.bip_0010),
        .table_invalid, .row_invalid => {
            if (ctx.selection.row < 0) return ins.a0.setString(m, "");
            return m.setError(errors.bip_0010);
        },
    }
}

/// OpTabcols (EdOperations.cs:2428): the column count into arg 0 (SetRawData); 0 with no table.
pub fn tabcols(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.selection.table < 0) return ins.a0.setValue(m, 0);
    const n = if (current(ctx)) |t| t.columns(ctx.selection.table) else 0;
    return ins.a0.setValue(m, n);
}

/// OpTabrows (EdOperations.cs:2485): the row count plus one ("including header"), as a uint,
/// into arg 0; 0 with no table.
pub fn tabrows(ctx: Ctx, m: *Machine, ins: *const Instruction) OpError!void {
    if (ctx.selection.table < 0) return ins.a0.setValue(m, 0);
    const n = if (current(ctx)) |t| t.rows(ctx.selection.table) else 0;
    return ins.a0.setValue(m, n +% 1);
}

const testing = std.testing;
const best_asm = @import("../testing/best_asm.zig");
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const reg = best_asm.reg;
const TestRig = operand.TestRig;
const Selection = tables.Selection;

/// Files by name, as an Ecu folder would hold them, matched without case; records the names
/// asked for.
const TestFiles = struct {
    files: []const struct { name: []const u8, data: []const u8 },
    asked: std.ArrayList([]const u8) = .empty,
    arena: std.mem.Allocator,

    fn load(ctx: *anyopaque, arena: std.mem.Allocator, name: []const u8) container.Error![]const u8 {
        const self: *TestFiles = @ptrCast(@alignCast(ctx));
        try self.asked.append(self.arena, try self.arena.dupe(u8, name));
        for (self.files) |f| {
            if (std.ascii.eqlIgnoreCase(f.name, name)) return arena.dupe(u8, f.data);
        }
        return error.FileNotFound;
    }

    fn loader(self: *TestFiles) container.Loader {
        return .{ .ctx = self, .loadFn = load };
    }
};

/// A machine running `code`, as a job of a program whose files are `units` ([0] the SGBD), from
/// unit `job_unit`; tabsetex finds `files`.
const Rig = struct {
    t: *TestRig,
    program: container.Program,
    job: container.Job,
    files: TestFiles,
    cache: Cache,
    selection: Selection = .{},
    /// When set, tabsetex looks here instead of in `files`.
    folder: ?container.Loader = null,

    fn create(code: *best_asm.Asm, units: []const []const u8, job_unit: u16, files: @FieldType(TestFiles, "files")) !*Rig {
        const r = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(r);
        const t = try TestRig.create(code.bytes(), 1024);
        errdefer t.destroy();
        const a = t.arena.allocator();
        const us = try a.alloc(container.Unit, units.len);
        for (units, us) |d, *u| u.* = .{ .name = "u.prg", .data = d, .file_type = 1, .string_size = 1024, .bip_version = 0, .uses = &.{} };
        r.* = .{
            .t = t,
            .program = .{ .units = us, .jobs = &.{} },
            .job = .{ .name = "J", .unit = job_unit, .offset = 0 },
            .files = .{ .files = files, .arena = a },
            .cache = undefined,
        };
        r.cache = try Cache.init(a, &r.program);
        return r;
    }

    fn destroy(r: *Rig) void {
        r.t.destroy();
        testing.allocator.destroy(r);
    }

    fn ctx(r: *Rig) Ctx {
        return .{ .program = &r.program, .job = &r.job, .loader = r.folder orelse r.files.loader(), .cache = &r.cache, .selection = &r.selection };
    }

    /// Runs the instruction at m.pc as the run loop does, a host opcode through this file's exec.
    fn step(r: *Rig) !void {
        return r.t.stepHost(exec, r.ctx());
    }

    fn mask(r: *Rig, code: errors.Code) void {
        r.t.m.trap_mask |= @as(u32, 1) << errors.trapBit(code);
    }
};

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

/// Writes `v` XORed into field `at` of table `i`'s entry in a built file.
fn putField(data: []u8, i: usize, at: usize, v: u32) void {
    const list: usize = @intCast(std.mem.readInt(i32, data[0x84..][0..4], .little));
    var buf: [4]u8 = undefined;
    std.mem.writeInt(u32, &buf, v, .little);
    for (buf, data[list + 4 + i * 0x50 + at ..][0..4]) |b, *d| d.* = b ^ 0xF7;
}

test "exec: the 8 mnemonics are run.zig's host entries; another opcode is NotPorted" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var b: SgbdBuilder = .init(arena.allocator());
    var code: best_asm.Asm = .init(arena.allocator());
    _ = code.op("ergs", str("X"), str("Y"));
    const r = try Rig.create(&code, &.{b.build()}, 0, &.{});
    defer r.destroy();
    var found: usize = 0;
    for (0..operand.opcode_count) |c| {
        const op = run.opcode(@intCast(c)).?;
        for (mnemonics) |n| {
            if (std.mem.eql(u8, n, op.mnemonic)) {
                try testing.expect(op.kind == .host);
                found += 1;
            }
        }
    }
    try testing.expectEqual(8, found);
    try testing.expectError(error.NotPorted, r.step());
}

test "tabset: a miss raises BIP-0010 and then selects the last table" {
    // Ops:2537: CloseTableFs first, then the lookup, then SetError: unmasked, the raise leaves no
    // table selected. Masked, the opcode goes on and selects the last table (GetTableIndex's
    // miss, Net:5132) without indexing it, so a seek in it is BIP-0010 (no column names yet).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const main = b.table("T0", &.{ &.{"K"}, &.{"a"} }).table("T1", &.{ &.{"K"}, &.{"b"} }).table("T2", &.{ &.{"K"}, &.{"c"} }).build();
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabset", str("T0"), .none).op("tabset", str("nope"), .none)
        .op("tabseek", str("K"), str("c")).op("tabline", .{ .imm8 = 0 }, .none);
    const r = try Rig.create(&code, &.{main}, 0, &.{});
    defer r.destroy();
    const m = &r.t.m;
    try r.step();
    try testing.expectEqual(Selection{ .table = 0 }, r.selection);
    const at = m.pc;
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.bip_0010, m.raised);
    try testing.expectEqual(Selection{}, r.selection);
    r.mask(errors.bip_0010);
    m.pc = at;
    try r.step();
    try testing.expectEqual(Selection{ .table = 2 }, r.selection);
    try testing.expectEqual(@as(i32, errors.trapBit(errors.bip_0010)), m.trap_bit);
    m.trap_bit = -1;
    try r.step(); // tabseek: T2 is not indexed
    try testing.expectEqual(@as(i32, errors.trapBit(errors.bip_0010)), m.trap_bit);
    try testing.expectEqual(Selection{ .table = 2 }, r.selection);
    try r.step(); // tabline needs no index
    try testing.expectEqual(Selection{ .table = 2, .row = 0 }, r.selection);

    // A file with no tables: the last is -1, no table.
    var e: SgbdBuilder = .init(a);
    var code2: best_asm.Asm = .init(a);
    _ = code2.op("tabset", str("T0"), .none);
    const r2 = try Rig.create(&code2, &.{e.build()}, 0, &.{});
    defer r2.destroy();
    r2.mask(errors.bip_0010);
    try r2.step();
    try testing.expectEqual(Selection{ .table = -1 }, r2.selection);
}

test "tabset: the same table again keeps the selected row; another table resets it" {
    // Ops:2537: the row is kept when the new table index equals the one before.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const main = b.table("T0", &.{ &.{"K"}, &.{"a"}, &.{"b"}, &.{"c"} }).table("T1", &.{ &.{"K"}, &.{"d"} }).build();
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabset", str("T0"), .none).op("tabline", .{ .imm8 = 2 }, .none).op("tabset", str("t0"), .none)
        .op("tabset", str("T1"), .none).op("tabline", .{ .imm8 = 0 }, .none).op("tabset", str("T0"), .none);
    const r = try Rig.create(&code, &.{main}, 0, &.{});
    defer r.destroy();
    try r.step();
    try r.step();
    try testing.expectEqual(Selection{ .table = 0, .row = 2 }, r.selection);
    try testing.expect(!r.t.m.flags.zero);
    try r.step();
    try testing.expectEqual(Selection{ .table = 0, .row = 2 }, r.selection);
    try r.step();
    try testing.expectEqual(Selection{ .table = 1, .row = -1 }, r.selection);
    try r.step();
    try r.step();
    try testing.expectEqual(Selection{ .table = 0, .row = -1 }, r.selection);
}

test "tabset in a base-file job looks in the base file's tables first" {
    // Ops:2537: with _sgbdBaseFs set (a job from a used file), the base file's tables first,
    // then the SGBD's. The row is kept when the index equals the one before, whichever file it
    // was in: "MainOnly" (the SGBD's table 0) keeps the row of the base file's table 0.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var mb: SgbdBuilder = .init(a);
    const main = mb.table("MainOnly", &.{ &.{"V"}, &.{"m"} }).table("Shared", &.{ &.{"V"}, &.{"main"} }).build();
    var bb: SgbdBuilder = .init(a);
    const base = bb.table("Shared", &.{ &.{"V"}, &.{"base"} }).build();
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabset", str("Shared"), .none).op("tabline", .{ .imm8 = 0 }, .none).op("tabget", .{ .reg_s = reg.S1 }, str("V"))
        .op("tabset", str("MainOnly"), .none).op("tabget", .{ .reg_s = reg.S2 }, str("V"));
    const r = try Rig.create(&code, &.{ main, base }, 1, &.{});
    defer r.destroy();
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .unit = 1 }, .table = 0 }, r.selection);
    try r.step();
    try r.step();
    try testing.expectEqualSlices(u8, "base\x00", r.t.content(reg.S1));
    try r.step();
    try testing.expectEqual(Selection{ .table = 0, .row = 0 }, r.selection);
    try r.step();
    try testing.expectEqualSlices(u8, "m\x00", r.t.content(reg.S2));

    // A job of the SGBD itself never looks in a used file.
    const own = try Rig.create(&code, &.{ main, base }, 0, &.{});
    defer own.destroy();
    try own.step();
    try testing.expectEqual(Selection{ .table = 1 }, own.selection);
}

test "tabsetex opens name.prg, then name.grp; a missing file is SYS-0002" {
    // Ops:2570: name.prg if there is one, else name.grp; neither is SYS-0002 with the selection
    // as it was (CloseTableFs is not reached). An empty name keeps the table file selected.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    var b3: SgbdBuilder = .init(a);
    var b4: SgbdBuilder = .init(a);
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabsetex", str("T"), str("ext")).op("tabline", .{ .imm8 = 0 }, .none).op("tabget", .{ .reg_s = reg.S1 }, str("V"))
        .op("tabsetex", str("T"), str("BOTH")).op("tabget", .{ .reg_s = reg.S2 }, str("V"))
        .op("tabsetex", str("T"), str("missing")).op("tabsetex", str("T"), str("")).op("tabget", .{ .reg_s = reg.S3 }, str("V"))
        .op("tabsetex", str("T"), str("ext"));
    const r = try Rig.create(&code, &.{b1.table("T", &.{ &.{"V"}, &.{"sgbd"} }).build()}, 0, &.{
        .{ .name = "ext.grp", .data = b2.fileType(0).table("T", &.{ &.{"V"}, &.{"grp"} }).build() },
        .{ .name = "both.prg", .data = b3.table("T", &.{ &.{"V"}, &.{"prg"} }).build() },
        .{ .name = "both.grp", .data = b4.fileType(0).table("T", &.{ &.{"V"}, &.{"grp2"} }).build() },
    });
    defer r.destroy();
    const m = &r.t.m;
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0 }, r.selection);
    try r.step();
    try r.step();
    try testing.expectEqualSlices(u8, "grp\x00", r.t.content(reg.S1));
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 1 }, .table = 0, .row = 0 }, r.selection);
    try r.step();
    try testing.expectEqualSlices(u8, "prg\x00", r.t.content(reg.S2));
    const at = m.pc;
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.sys_0002, m.raised);
    try testing.expectEqual(Selection{ .file = .{ .other = 1 }, .table = 0, .row = 0 }, r.selection);
    r.mask(errors.sys_0002);
    m.pc = at;
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 1 }, .table = 0, .row = 0 }, r.selection);
    try r.step();
    try r.step();
    try testing.expectEqualSlices(u8, "prg\x00", r.t.content(reg.S3));
    try r.step(); // ext again: read once, not asked for again
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0, .row = 0 }, r.selection);
    const asked = [_][]const u8{ "ext.prg", "ext.grp", "BOTH.prg", "missing.prg", "missing.grp", "missing.prg", "missing.grp" };
    try testing.expectEqual(asked.len, r.files.asked.items.len);
    for (asked, r.files.asked.items) |want, got| try testing.expectEqualStrings(want, got);
}

test "tabsetex finds a file of the Ecu folder by its name only: a path is SYS-0002 (D20)" {
    // EdiabasLib joins the name to the Ecu path (Ops:2577), so "../out" would open a file beside
    // the folder. Here only a plain name of the folder is found, whatever its case on disk. Each
    // refusal, named: `..` with a forward slash and with a backslash, a forward slash inside the
    // folder's own path, the absolute path of the file beside the folder and a rooted name, a
    // drive letter, a dot (an extension given), a name the folder has as a directory. A NUL
    // cannot reach the folder: GetStringData ends the name at the first zero byte, so
    // "in\0/../out" is "in" and is found. An empty name opens nothing and keeps the table file
    // selected (Ops:2576).
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    var b3: SgbdBuilder = .init(a);
    try tmp.dir.createDir(io, "ecu", .default_dir);
    try tmp.dir.writeFile(io, .{ .sub_path = "out.prg", .data = b1.table("T", &.{ &.{"V"}, &.{"out"} }).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "ecu/IN.PRG", .data = b2.table("T", &.{ &.{"V"}, &.{"in"} }).build() });
    var ecu = try tmp.dir.openDir(io, "ecu", .{ .iterate = true });
    defer ecu.close(io);
    var d: container.DirLoader = .{ .io = io, .dir = ecu };
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabsetex", str("T"), str("in")).op("tabline", .{ .imm8 = 0 }, .none).op("tabget", .{ .reg_s = reg.S1 }, str("V"));
    const outside = try tmp.dir.realPathFileAlloc(io, "out.prg", a);
    const refused = [_][]const u8{ "../out", "..\\out", "../ecu/in", "sub/in", outside[0 .. outside.len - ".prg".len], "/out", "C:in", "C:\\in", "in.prg", "ecu" };
    for (refused) |name| _ = code.op("tabsetex", str("T"), .{ .imm_str = try std.mem.concat(a, u8, &.{ name, "\x00" }) });
    _ = code.op("tabsetex", str("T"), str("in\x00/../out")).op("tabsetex", str("T"), str(""));
    try tmp.dir.createDir(io, "ecu/sub", .default_dir);
    try tmp.dir.writeFile(io, .{ .sub_path = "ecu/sub/in.prg", .data = b1.build() });
    const r = try Rig.create(&code, &.{b3.build()}, 0, &.{});
    defer r.destroy();
    r.folder = .dir(&d);
    const m = &r.t.m;
    for (0..3) |_| try r.step();
    try testing.expectEqualSlices(u8, "in\x00", r.t.content(reg.S1));
    for (refused) |name| {
        errdefer std.debug.print("tabsetex \"{s}\" was not refused\n", .{name});
        m.raised = errors.err_none;
        try testing.expectError(error.Raised, r.step());
        try testing.expectEqual(errors.sys_0002, m.raised);
        try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0, .row = 0 }, r.selection);
    }
    try r.step(); // "in\0/../out": "in"
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0, .row = 0 }, r.selection);
    try r.step(); // "": no file opened, the same one kept
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0, .row = 0 }, r.selection);
}

test "tabsetex: a file found but too large to read closes the table file, then SYS-0002" {
    // Ops:2618: an open that fails inside tabsetex's try comes after CloseTableFs. Here that is a
    // file over the SGBD size cap (sgbd.max_file_bytes).
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var b1: SgbdBuilder = .init(a);
    try tmp.dir.writeFile(io, .{ .sub_path = "ok.prg", .data = b1.table("T", &.{ &.{"V"}, &.{"ok"} }).build() });
    var big = try tmp.dir.createFile(io, "BIG.prg", .{});
    defer big.close(io);
    try big.setLength(io, @import("../sgbd.zig").max_file_bytes + 1);
    var d: container.DirLoader = .{ .io = io, .dir = tmp.dir };
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabsetex", str("T"), str("ok")).op("tabsetex", str("T"), str("big"));
    var b3: SgbdBuilder = .init(a);
    const r = try Rig.create(&code, &.{b3.build()}, 0, &.{});
    defer r.destroy();
    r.folder = .dir(&d);
    const m = &r.t.m;
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0 }, r.selection);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.sys_0002, m.raised);
    try testing.expectEqual(Selection{}, r.selection);
}

test "tabsetex: a cancel inside the file's lookup or read is handed on as Canceled, never SYS-0002" {
    // Ruling R-fopencancel, for the other opcode that reaches the Ecu folder in a job: a cancel
    // delivered to the loader's Io calls comes back as error.Canceled (the job ends cancelled),
    // with nothing selected and nothing cached, so the same name is looked for again. The SGBD
    // loader opens the file without blocking, outside the Io (README D31), so the first Io call
    // after the listing is the stat of the open file.
    const test_ecu = @import("../testing/ecu.zig");
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    var b1: SgbdBuilder = .init(a);
    try tmp.dir.writeFile(io, .{ .sub_path = "ok.prg", .data = b1.table("T", &.{ &.{"V"}, &.{"ok"} }).build() });
    var vtable: std.Io.VTable = undefined;
    for ([_]test_ecu.CancelAt{ .dir_read, .file_stat, .file_length, .file_read_positional }) |at| {
        errdefer std.debug.print("cancel at {s}\n", .{@tagName(at)});
        var d: container.DirLoader = .{ .io = test_ecu.cancelingIo(&vtable, at), .dir = tmp.dir };
        var code: best_asm.Asm = .init(a);
        _ = code.op("tabsetex", str("T"), str("ok"));
        var b3: SgbdBuilder = .init(a);
        const r = try Rig.create(&code, &.{b3.build()}, 0, &.{});
        defer r.destroy();
        r.folder = .dir(&d);
        try testing.expectError(error.Canceled, r.step());
        try testing.expectEqual(errors.err_none, r.t.m.error_last);
        try testing.expectEqual(Selection{}, r.selection);
        try testing.expectEqual(0, r.cache.others.items.len);
    }
}

test "tabsetex: two files whose names differ only by letter case close the table file, then SYS-0002" {
    // Ops:2618, as above, for a file found but ambiguous (D16). A Mac's default volume and
    // Windows cannot hold both names, so this skips there, as main's case tests do; Linux runs it
    // (scripts/linux-suite.sh fails on a skip).
    const io = testing.io;
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = testing.tmpDir(.{ .iterate = true });
    defer tmp.cleanup();
    if (!try @import("../testing/ecu.zig").caseSensitive(io, tmp.dir)) return error.SkipZigTest;
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    try tmp.dir.writeFile(io, .{ .sub_path = "ok.prg", .data = b1.table("T", &.{ &.{"V"}, &.{"ok"} }).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "twin.prg", .data = b2.table("T", &.{ &.{"V"}, &.{"a"} }).build() });
    try tmp.dir.writeFile(io, .{ .sub_path = "TWIN.PRG", .data = b2.build() });
    var d: container.DirLoader = .{ .io = io, .dir = tmp.dir };
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabsetex", str("T"), str("ok")).op("tabsetex", str("T"), str("twin"));
    var b3: SgbdBuilder = .init(a);
    const r = try Rig.create(&code, &.{b3.build()}, 0, &.{});
    defer r.destroy();
    r.folder = .dir(&d);
    const m = &r.t.m;
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0 }, r.selection);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.sys_0002, m.raised);
    try testing.expectEqual(Selection{}, r.selection);
}

test "quirk: tabset finds a table whose row count $FFFFFFFF wraps Rows + 1 to 0: tabrows 0, its seeks and tabget BIP-0010" {
    // IndexTable (Net:5072) walks `Rows + 1` rows as a UInt32 sum: 0 for $FFFFFFFF, so tabset
    // finds the table and raises nothing, but it has no column names. tabrows is Rows + 1: 0.
    // tabseek and tabseeku miss the column: -1, BIP-0010, the row kept. tabget: the column is
    // invalid, so BIP-0010 even at row -1. tabline compares with Rows itself: row 5 is found;
    // $FFFFFFFF is past it, the last row (Int32)$FFFFFFFE = -2, BIP-0010, and the row is set.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const main = b.table("W", &.{ &.{"K"}, &.{"a"} }).build();
    putField(main, 0, 0x4C, 0xFFFFFFFF);
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabset", str("W"), .none).op("tabrows", .{ .reg_l = reg.L0 }, .none).op("tabcols", .{ .reg_l = reg.L1 }, .none)
        .op("tabseek", str("K"), str("a")).op("tabseeku", str("K"), .{ .imm8 = 0 }).op("tabget", .{ .reg_s = reg.S1 }, str("K"))
        .op("tabline", .{ .imm8 = 5 }, .none).op("tabget", .{ .reg_s = reg.S2 }, str("K")).op("tabline", .{ .imm32 = 0xFFFFFFFF }, .none);
    const r = try Rig.create(&code, &.{main}, 0, &.{});
    defer r.destroy();
    const m = &r.t.m;
    r.mask(errors.bip_0010);
    const bit: i32 = errors.trapBit(errors.bip_0010);
    try r.t.s(reg.S1, "old\x00");
    try r.t.setReg(reg.L0, 0x7777);
    try r.step();
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqual(Selection{ .table = 0 }, r.selection);
    try r.step();
    try r.step();
    try testing.expectEqual(0, r.t.long(0));
    try testing.expectEqual(1, r.t.long(1));
    for (0..3) |_| {
        m.trap_bit = -1;
        try r.step();
        try testing.expectEqual(bit, m.trap_bit);
        try testing.expectEqual(Selection{ .table = 0 }, r.selection);
    }
    try testing.expectEqualSlices(u8, "old\x00", r.t.content(reg.S1));
    m.trap_bit = -1;
    try r.step();
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqual(Selection{ .table = 0, .row = 5 }, r.selection);
    try testing.expect(!m.flags.zero);
    try r.step();
    try testing.expectEqual(bit, m.trap_bit);
    m.trap_bit = -1;
    try r.step();
    try testing.expectEqual(bit, m.trap_bit);
    try testing.expectEqual(Selection{ .table = 0, .row = -2 }, r.selection);
    try testing.expect(m.flags.zero);
}

test "tabget: a negative row with a valid column is an empty string and no error" {
    // Ops:2442: GetTableEntry gives null; with the row below 0 and the column valid, the string
    // is set empty ("EDIABAS returns garbage … but no error is raised"). A bad column, or a row
    // at or past the row count, is BIP-0010. The row a tabsetex keeps (same index, Ops:2570)
    // can lie past the new table's rows.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b1: SgbdBuilder = .init(a);
    var b2: SgbdBuilder = .init(a);
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabget", .{ .reg_s = reg.S1 }, str("V")).op("tabset", str("T"), .none).op("tabget", .{ .reg_s = reg.S1 }, str("V"))
        .op("tabget", .{ .reg_s = reg.S1 }, str("nope")).op("tabline", .{ .imm8 = 1 }, .none).op("tabget", .{ .reg_s = reg.S2 }, str("v"))
        .op("tabsetex", str("T"), str("small")).op("tabget", .{ .reg_s = reg.S3 }, str("V"));
    const r = try Rig.create(&code, &.{b1.table("T", &.{ &.{ "K", "V" }, &.{ "a", "1" }, &.{ "b", "2" } }).build()}, 0, &.{
        .{ .name = "small.prg", .data = b2.table("T", &.{ &.{ "K", "V" }, &.{ "z", "9" } }).build() },
    });
    defer r.destroy();
    const m = &r.t.m;
    try r.t.s(reg.S1, "old\x00");
    try testing.expectError(error.Raised, r.step()); // no table
    try testing.expectEqual(errors.bip_0010, m.raised);
    try r.step();
    try r.step();
    try testing.expectEqualSlices(u8, "", r.t.content(reg.S1));
    try testing.expectError(error.Raised, r.step()); // a bad column, row -1 or not
    try r.step();
    try r.step();
    try testing.expectEqualSlices(u8, "2\x00", r.t.content(reg.S2));
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0, .row = 1 }, r.selection);
    try testing.expectError(error.Raised, r.step()); // row 1 of a table of one row
    try testing.expectEqual(errors.bip_0010, m.raised);
}

test "tabrows is the row count plus one, as upstream answers" {
    // Ops:2485: GetTableRows + 1 (the column names counted), as a uint: a row count of
    // $FFFFFFFF answers 0. Ops:2428: tabcols the column count. No table: 0 for both, no error.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const main = b.table("T", &.{ &.{ "A", "B" }, &.{ "1", "2" }, &.{ "3", "4" } }).table("Huge", &.{ &.{"K"}, &.{"x"} }).build();
    putField(main, 1, 0x4C, 0xFFFFFFFF);
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabrows", .{ .reg_l = reg.L0 }, .none).op("tabcols", .{ .reg_l = reg.L1 }, .none)
        .op("tabset", str("T"), .none).op("tabrows", .{ .reg_l = reg.L0 }, .none).op("tabcols", .{ .reg_l = reg.L1 }, .none)
        .op("tabset", str("nope"), .none).op("tabrows", .{ .reg_l = reg.L2 }, .none).op("tabcols", .{ .reg_l = reg.L3 }, .none);
    const r = try Rig.create(&code, &.{main}, 0, &.{});
    defer r.destroy();
    for ([_]u8{ reg.L0, reg.L1, reg.L2, reg.L3 }) |l| try r.t.setReg(l, 0x7777);
    try r.step();
    try r.step();
    try testing.expectEqual(0, r.t.long(0));
    try testing.expectEqual(0, r.t.long(1));
    for (0..3) |_| try r.step();
    try testing.expectEqual(3, r.t.long(0));
    try testing.expectEqual(2, r.t.long(1));
    r.mask(errors.bip_0010);
    for (0..3) |_| try r.step(); // Huge, selected by the miss and never walked
    try testing.expectEqual(0, r.t.long(2));
    try testing.expectEqual(1, r.t.long(3));
}

test "tabseek and tabseeku: a hit selects its row and clears Zero; a miss selects the last row and sets it" {
    // Ops:2499 and :2518: Zero = !found; a row below 0 (a bad column, or no rows) is BIP-0010
    // and the row stays.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const main = b.table("T", &.{ &.{ "K", "N" }, &.{ "a", "7" }, &.{ "b", "0x10" }, &.{ "c", "9" } }).build();
    var code: best_asm.Asm = .init(a);
    _ = code.op("tabset", str("T"), .none).op("tabseek", str("k"), str("B")).op("tabseek", str("K"), str("zz"))
        .op("tabseeku", str("N"), .{ .imm8 = 16 }).op("tabseeku", str("N"), .{ .imm8 = 1 }).op("tabseek", str("X"), str("a"));
    const r = try Rig.create(&code, &.{main}, 0, &.{});
    defer r.destroy();
    const m = &r.t.m;
    try r.step();
    try r.step();
    try testing.expectEqual(1, r.selection.row);
    try testing.expect(!m.flags.zero);
    try r.step();
    try testing.expectEqual(2, r.selection.row);
    try testing.expect(m.flags.zero);
    try r.step();
    try testing.expectEqual(1, r.selection.row);
    try testing.expect(!m.flags.zero);
    try r.step();
    try testing.expectEqual(2, r.selection.row);
    try testing.expect(m.flags.zero);
    m.flags.zero = false;
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(2, r.selection.row);
    try testing.expect(!m.flags.zero);
}

test "README D33: tables that overlap index no more cells, all told, than the file has bytes; a table selected again is not counted again" {
    // Eight tables, every one pointing at T0's cells (201 of them: a column name and 200 rows).
    // Each fits the file on its own, so each IndexTable walks it; together they would make the
    // engine index (number of tables) x the file's size. The job selects T0 again and again
    // (built once, counted once), then each other table in turn: the tabset whose table takes
    // the count past the file's length fails as a table walked past the file's end fails.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const n_tables = 8;
    const rows = 200;
    var cells: [rows + 1][]const []const u8 = undefined;
    cells[0] = &.{"K"};
    for (cells[1..]) |*c| c.* = &.{"a"};
    var b: SgbdBuilder = .init(a);
    _ = b.table("T0", &cells);
    const names = [n_tables][]const u8{ "T0", "T1", "T2", "T3", "T4", "T5", "T6", "T7" };
    for (names[1..]) |name| _ = b.table(name, &.{ &.{"K"}, &.{"a"} });
    const data = b.build();
    const list: usize = @intCast(std.mem.readInt(i32, data[0x84..][0..4], .little));
    var raw: [4]u8 = undefined;
    for (data[list + 4 + 0x40 ..][0..4], &raw) |d, *c| c.* = d ^ 0xF7;
    const t0_cells = std.mem.readInt(u32, &raw, .little);
    for (1..n_tables) |i| {
        putField(data, i, 0x40, t0_cells);
        putField(data, i, 0x4C, rows);
    }
    const per_table: usize = rows + 1;
    // The first table whose cells take the count past the file's length.
    const failing = data.len / per_table;
    try testing.expect(failing >= 2 and failing < n_tables);

    var code: best_asm.Asm = .init(a);
    for (0..20) |_| _ = code.op("tabset", str("T0"), .none);
    inline for (names[1..]) |name| _ = code.op("tabset", str(name), .none);
    const r = try Rig.create(&code, &.{data}, 0, &.{});
    defer r.destroy();
    for (0..20) |_| try r.step();
    for (1..failing) |_| try r.step();
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings(walk_message, r.t.m.failure);
}

test "tables at run time: a table that lies about itself fails the job, or is SYS-0002 for tabsetex" {
    // Review Focus 1, through the opcodes. The SGBD's table list is read at open (OpenSgbdFs,
    // Net:3946): Cache.init fails. A table walked by tabset (IndexTable) and a base file's list
    // (SetTableFs inside tabset) fail the job, as upstream's exception does. tabsetex's own
    // read is inside its try (Ops:2620): SYS-0002, with the file selected and no tables, so a
    // later lookup in it finds table 0 and nothing in it.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    const main = b.table("Good", &.{ &.{"K"}, &.{"a"} }).table("Bad", &.{ &.{"K"}, &.{"a"} }).build();
    putField(main, 1, 0x40, @intCast(main.len));
    var bb: SgbdBuilder = .init(a);
    const broken = bb.table("T", &.{ &.{"K"}, &.{"a"} }).build();
    std.mem.writeInt(i32, broken[0x84..][0..4], @intCast(broken.len), .little);

    try testing.expectError(error.Corrupt, Cache.init(a, &.{ .units = &.{.{ .name = "b.prg", .data = broken, .file_type = 1, .string_size = 1024, .bip_version = 0, .uses = &.{} }}, .jobs = &.{} }));

    var code: best_asm.Asm = .init(a);
    _ = code.op("tabset", str("Bad"), .none).op("tabsetex", str("T"), str("broken")).op("tabsetex", str("T"), str(""))
        .op("tabget", .{ .reg_s = reg.S1 }, str("K")).op("tabrows", .{ .reg_l = reg.L0 }, .none).op("tabcols", .{ .reg_l = reg.L1 }, .none)
        .op("tabline", .{ .imm8 = 0 }, .none);
    const r = try Rig.create(&code, &.{main}, 0, &.{.{ .name = "broken.prg", .data = broken }});
    defer r.destroy();
    const m = &r.t.m;
    try testing.expectError(error.Failed, r.step());
    try testing.expectEqualStrings(walk_message, m.failure);
    try testing.expectError(error.Raised, r.step());
    try testing.expectEqual(errors.sys_0002, m.raised);
    try testing.expectEqual(Selection{ .file = .{ .other = 0 } }, r.selection);
    r.mask(errors.sys_0002);
    r.mask(errors.bip_0010);
    try r.step();
    try testing.expectEqual(Selection{ .file = .{ .other = 0 }, .table = 0 }, r.selection);
    try r.t.s(reg.S1, "old\x00");
    try r.step();
    try testing.expectEqualSlices(u8, "", r.t.content(reg.S1));
    try r.step();
    try r.step();
    try testing.expectEqual(1, r.t.long(0));
    try testing.expectEqual(0, r.t.long(1));
    m.trap_bit = -1;
    try r.step();
    try testing.expectEqual(@as(i32, errors.trapBit(errors.bip_0010)), m.trap_bit);
    try testing.expectEqual(-1, r.selection.row);
    try testing.expect(m.flags.zero);

    // A base file whose list does not fit: the tabset of a job from it fails.
    var code2: best_asm.Asm = .init(a);
    _ = code2.op("tabset", str("Good"), .none);
    const r2 = try Rig.create(&code2, &.{ main, broken }, 1, &.{});
    defer r2.destroy();
    try testing.expectError(error.Failed, r2.step());
    try testing.expectEqualStrings(list_message, r2.t.m.failure);
}
