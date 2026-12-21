//! The mutation pass (publish plan, task 9): an SGBD file from a stranger, truncated, with its
//! counts and offsets at their limits, naming itself in its uses list or with a job that never
//! ends, must end in an error or a refusal: never a crash, a read outside the file, unbounded
//! memory or an unbounded run. "Mutation" means mutated input files, not mutated code.
//!
//! `survive` is the property, shared with the fuzz targets (fuzz.zig): for any bytes given as an
//! SGBD file it parses them (sgbd.parse) and reads every job's code, every table and the info
//! section; opens them as a program (container.open) through a loader that serves the same bytes
//! under every name it is asked for, so a uses list or a tabsetex that names the file itself is
//! exercised; and runs every job once on the offline interface with at most `Budget.max_steps`
//! steps. Any error or outcome of those is fine. A finding is a panic or a tripped safety check
//! (the suite runs in Debug, the fuzzer in ReleaseSafe), more than `Budget.max_alloc` bytes held
//! for one input (error.OverBudget), or a leak the testing allocator reports.
//!
//! The seeds are files this repo writes (fixtures.zig's fix_core.prg and fix_files.prg, and four
//! made here), and upstream's test SGBDs when the submodule is present. No BMW file is a seed. A
//! finding is reduced to a builder call plus a patch of named bytes before it becomes a test.
//!
//! These tests are fixtures.zig's (its module holds the fixtures), never the installed engine's.

const std = @import("std");
const ediabasd = @import("ediabasd");
const fixtures = @import("fixtures.zig");
const sgbd = ediabasd.sgbd;
const interp = ediabasd.interp;
const container = interp.container;
const best_asm = ediabasd.testing.best_asm;
const SgbdBuilder = ediabasd.testing.sgbd_builder.SgbdBuilder;
const Allocator = std.mem.Allocator;
const reg = best_asm.reg;

pub const Seed = struct { name: []const u8, bytes: []const u8 };

/// What one input may take. max_steps is per job.
pub const Budget = struct { max_steps: u64 = 100_000, max_alloc: usize = 64 << 20 };

/// How far `surviveTo` goes: the fuzz targets each stop at one.
pub const Stage = enum { parse, open, run };

/// The property at its full reach, with the default budget.
pub fn survive(gpa: Allocator, bytes: []const u8) !void {
    return surviveTo(gpa, bytes, .{}, .run);
}

/// The property, up to `stage`. error.OverBudget: the input held more than budget.max_alloc
/// bytes at once (an allocation past it is refused, so the run ends there). Any other error is
/// the harness's own (OutOfMemory).
///
/// What the engine allocates for the input lives in one arena, freed whole, as the engine keeps
/// an open SGBD; `gpa` (the testing allocator, which reports leaks) holds what lives outside it.
/// The arena's own pages come from smp_allocator, not `gpa`: the testing allocator records a
/// stack trace for every allocation and resize, and the arena grows by resizing, which made one
/// input of a 200-job file take most of a second in Debug.
pub fn surviveTo(gpa: Allocator, bytes: []const u8, budget: Budget, stage: Stage) !void {
    var counting: Counting = .{ .child = std.heap.smp_allocator, .limit = budget.max_alloc };
    var arena_state: std.heap.ArenaAllocator = .init(counting.allocator());
    defer arena_state.deinit();
    stages(gpa, arena_state.allocator(), bytes, budget, stage) catch |e| switch (e) {
        error.OutOfMemory => return if (counting.over) error.OverBudget else error.OutOfMemory,
        else => |other| return other,
    };
    // A refusal the engine turned into an outcome (a job failed) still counts.
    if (counting.over) return error.OverBudget;
}

fn stages(gpa: Allocator, a: Allocator, bytes: []const u8, budget: Budget, stage: Stage) !void {
    var diag: sgbd.Diagnostic = .{};
    if (sgbd.parse(a, bytes, &diag)) |file| {
        for (file.jobs) |j| _ = try file.jobCode(a, j.name);
        for (file.table_names) |name| _ = file.table(a, name, &diag) catch |e| switch (e) {
            error.NotSgbd => null,
            error.OutOfMemory => return error.OutOfMemory,
        };
        for (file.info) |line| _ = file.infoValue(line.key);
    } else |e| switch (e) {
        error.NotSgbd => {},
        error.OutOfMemory => return error.OutOfMemory,
    }
    if (stage == .parse) return;

    var self_loader: SelfLoader = .{ .bytes = bytes };
    var cdiag: container.Diagnostic = .{};
    const program = container.open(a, self_loader.loader(), "mutant", &cdiag) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.NotSgbd, error.FileNotFound, error.Ambiguous, error.Canceled => return,
    };
    // An engine error is an outcome like any other; only running out of the budget is not.
    for (program.units) |*u| _ = container.jobNames(a, u) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.NotSgbd, error.FileNotFound, error.Ambiguous, error.Canceled => continue,
    };
    if (stage == .open) return;

    try runEvery(gpa, a, &program, self_loader.loader(), budget);
}

/// Every job of the program once, in its order, on one job host and machine as the engine keeps
/// them for an open SGBD: the offline interface, a fixed clock, no user file that opens.
fn runEvery(gpa: Allocator, a: Allocator, program: *const container.Program, loader: container.Loader, budget: Budget) !void {
    var cache = interp.ops_tables.Cache.init(a, program) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.Corrupt => return, // the engine's open fails (ReadAllTables' exception)
    };
    var offline: interp.iface_offline.Offline = .{};
    const interface = offline.interface();
    var props: interp.props.Props = try .init(a, "/ecu");
    interp.host.setInterface(&props, interface) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return error.TestUnexpectedResult,
    };
    // testing/no_files.zig: every fopen fails (BIP-0006), and nothing on disk is read.
    var user_files: interp.files.Files = .init(a, ediabasd.testing.no_files.io, std.Io.Dir.cwd(), "");
    defer user_files.deinit();
    // The clock records each wait in `gpa`, outside the budget; emptied after each job.
    var fixed: interp.clock.Fixed = .{ .gpa = gpa, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
    defer fixed.deinit();
    var host: interp.host.JobHost = .init(a, .{
        .program = program,
        .loader = loader,
        .cache = &cache,
        .props = &props,
        .files = &user_files,
        .clock = fixed.clock(),
        .interface = interface,
    });
    var shared: interp.machine.SharedMemory = .init(a);
    defer shared.deinit();
    var m: interp.machine.Machine = try .init(a, &shared);
    for (program.jobs) |*job| {
        // WriteFailed (a trace line; none is written here) is an outcome too: the next job runs.
        _ = host.runJob(&m, job, .{ .max_steps = budget.max_steps }) catch |e| switch (e) {
            error.OutOfMemory => return error.OutOfMemory,
            error.WriteFailed => {},
        };
        fixed.slept.clearRetainingCapacity();
    }
}

/// The same bytes under every name: the file itself, each file its uses list names and each
/// file a tabsetex asks for. Larger than sgbd.max_file_bytes is NotSgbd, as container.DirLoader
/// answers.
const SelfLoader = struct {
    bytes: []const u8,

    fn loader(self: *SelfLoader) container.Loader {
        return .{ .ctx = self, .loadFn = load };
    }

    fn load(ctx: *anyopaque, _: Allocator, _: []const u8) container.Error![]const u8 {
        const self: *SelfLoader = @ptrCast(@alignCast(ctx));
        if (self.bytes.len > sgbd.max_file_bytes) return error.NotSgbd;
        return self.bytes;
    }
};

/// An allocator over `child` that refuses any allocation that would take the bytes held past
/// `limit`, and remembers that it did.
const Counting = struct {
    child: Allocator,
    limit: usize,
    held: usize = 0,
    over: bool = false,

    fn allocator(self: *Counting) Allocator {
        return .{ .ptr = self, .vtable = &.{ .alloc = alloc, .resize = resize, .remap = remap, .free = free } };
    }

    fn room(self: *Counting, more: usize) bool {
        if (more <= self.limit - self.held) return true;
        self.over = true;
        return false;
    }

    fn alloc(ctx: *anyopaque, len: usize, alignment: std.mem.Alignment, ret_addr: usize) ?[*]u8 {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        if (!self.room(len)) return null;
        const p = self.child.rawAlloc(len, alignment, ret_addr) orelse return null;
        self.held += len;
        return p;
    }

    fn resize(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ret_addr: usize) bool {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        if (new_len > memory.len and !self.room(new_len - memory.len)) return false;
        if (!self.child.rawResize(memory, alignment, new_len, ret_addr)) return false;
        self.held = self.held - memory.len + new_len;
        return true;
    }

    fn remap(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, new_len: usize, ret_addr: usize) ?[*]u8 {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        if (new_len > memory.len and !self.room(new_len - memory.len)) return null;
        const p = self.child.rawRemap(memory, alignment, new_len, ret_addr) orelse return null;
        self.held = self.held - memory.len + new_len;
        return p;
    }

    fn free(ctx: *anyopaque, memory: []u8, alignment: std.mem.Alignment, ret_addr: usize) void {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        self.child.rawFree(memory, alignment, ret_addr);
        self.held -= memory.len;
    }
};

// The seeds.

fn str(comptime s: []const u8) best_asm.Arg {
    return .{ .imm_str = s ++ "\x00" };
}

/// The end of a job: two eoj, as upstream's compiled jobs end.
fn end(a: *best_asm.Asm) []const u8 {
    return a.op("eoj", .none, .none).op("eoj", .none, .none).bytes();
}

fn initDone(arena: Allocator) []const u8 {
    var a: best_asm.Asm = .init(arena);
    _ = a.op("ergi", str("DONE"), .{ .imm16 = 1 });
    return end(&a);
}

/// Three tables of two columns (the first with 50 rows) and a job that reads them with every
/// table opcode, tabsetex on its own name included.
fn tablesSeed(arena: Allocator) []const u8 {
    var j: best_asm.Asm = .init(arena);
    _ = j.op("tabset", str("T1"), .none)
        .op("tabseek", str("KEY"), str("R25"))
        .op("tabget", .{ .reg_s = reg.S1 }, str("VAL"))
        .op("ergs", str("T1_R25"), .{ .reg_s = reg.S1 })
        .op("tabrows", .{ .reg_l = reg.L0 }, .none)
        .op("ergl", str("T1_ROWS"), .{ .reg_l = reg.L0 })
        .op("tabcols", .{ .reg_l = reg.L1 }, .none)
        .op("ergl", str("T1_COLS"), .{ .reg_l = reg.L1 })
        .op("tabset", str("T2"), .none)
        .op("tabline", .{ .imm8 = 2 }, .none)
        .op("tabget", .{ .reg_s = reg.S2 }, str("VAL"))
        .op("ergs", str("T2_LINE2"), .{ .reg_s = reg.S2 })
        .op("tabseeku", str("KEY"), str("ZZ"))
        .op("tabsetex", str("T3"), str("mut_tables"))
        .op("tabline", .{ .imm8 = 0 }, .none)
        .op("tabget", .{ .reg_s = reg.S3 }, str("VAL"))
        .op("ergs", str("T3_LINE0"), .{ .reg_s = reg.S3 });
    var b: SgbdBuilder = .init(arena);
    _ = b.info("ECU:MUT_TABLES\nORIGIN:bimmer-bridge ediabasd/src/testing/mutate.zig\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initDone(arena))
        .job("READ_TABLES", "JOBCOMMENT:Reads the three tables\n", end(&j));
    _ = b.table("T1", rowsOf(arena, "R", 50));
    _ = b.table("T2", rowsOf(arena, "S", 5));
    _ = b.table("T3", rowsOf(arena, "U", 1));
    return b.build();
}

/// KEY and VAL, then `n` rows: `prefix`0, 0 to `prefix`n-1, n-1.
fn rowsOf(arena: Allocator, comptime prefix: []const u8, n: usize) []const []const []const u8 {
    const rows = arena.alloc([]const []const u8, n + 1) catch @panic("mutate: out of memory");
    rows[0] = &.{ "KEY", "VAL" };
    for (rows[1..], 0..) |*row, i| {
        const cells = arena.alloc([]const u8, 2) catch @panic("mutate: out of memory");
        cells[0] = std.fmt.allocPrint(arena, prefix ++ "{d}", .{i}) catch @panic("mutate: out of memory");
        cells[1] = std.fmt.allocPrint(arena, "{d}", .{i}) catch @panic("mutate: out of memory");
        row.* = cells;
    }
    return rows;
}

/// A file that uses two others; the loader serves it for both, so it uses itself twice.
fn usesSeed(arena: Allocator) []const u8 {
    var j: best_asm.Asm = .init(arena);
    _ = j.op("ergs", str("OWN"), str("x"));
    var b: SgbdBuilder = .init(arena);
    return b.info("ECU:MUT_USES\n")
        .job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initDone(arena))
        .job("OWN", "JOBCOMMENT:A result\n", end(&j))
        .uses(&.{ "mut_base_a", "mut_base_b" })
        .build();
}

/// No info section: the header's info offset is -1.
fn noInfoSeed(arena: Allocator) []const u8 {
    var j: best_asm.Asm = .init(arena);
    _ = j.op("ergs", str("OWN"), str("x"));
    var b: SgbdBuilder = .init(arena);
    return b.noInfo()
        .codeJob("INITIALISIERUNG", initDone(arena))
        .codeJob("OWN", end(&j))
        .build();
}

/// 200 jobs, each storing its number.
fn manyJobsSeed(arena: Allocator) []const u8 {
    var b: SgbdBuilder = .init(arena);
    _ = b.info("ECU:MUT_MANY\n").job("INITIALISIERUNG", "JOBCOMMENT:Sets DONE\n", initDone(arena));
    for (1..200) |i| {
        var j: best_asm.Asm = .init(arena);
        _ = j.op("ergi", str("N"), .{ .imm16 = @intCast(i) });
        const name = std.fmt.allocPrint(arena, "J{d:0>3}", .{i}) catch @panic("mutate: out of memory");
        _ = b.job(name, "JOBCOMMENT:Its number\n", end(&j));
    }
    return b.build();
}

const builder_seed_count = 6;

/// The files this repo writes, in a fixed order.
pub fn builderSeeds(arena: Allocator) Allocator.Error![]const Seed {
    const list = [builder_seed_count]Seed{
        .{ .name = "fix_core.prg", .bytes = fixtures.fixCore(arena) },
        .{ .name = "fix_files.prg", .bytes = fixtures.fixFiles(arena) },
        .{ .name = "mut_tables", .bytes = tablesSeed(arena) },
        .{ .name = "mut_uses", .bytes = usesSeed(arena) },
        .{ .name = "mut_no_info", .bytes = noInfoSeed(arena) },
        .{ .name = "mut_many", .bytes = manyJobsSeed(arena) },
    };
    return arena.dupe(Seed, &list);
}

/// Upstream's own test SGBDs: the five policy/cases/golden/bestdis-listings.json holds. The folder's
/// other files (adapter_prg.prg, d60m47a0_dcan.prg, dm338ds1_interbyte.prg) are BMW's SGBDs that
/// upstream tests with, and no BMW file is a seed.
pub const upstream_seeds = [_][]const u8{ "base1.prg", "base2.prg", "cmd_ident.grp", "cmd_test1.prg", "cmd_test2.prg" };

/// builderSeeds, then `upstream_seeds`, read at run time from upstream's test folder when it is
/// there (testing/ecu.zig: missing, they are left out, or it fails under -Drequire_test_ecu=true).
pub fn seeds(io: std.Io, arena: Allocator) ![]const Seed {
    var list: std.ArrayList(Seed) = .empty;
    try list.appendSlice(arena, try builderSeeds(arena));
    // SkipZigTest is in openTestEcu's error set only when the folder is not required.
    var dir = ediabasd.testing.ecu.openTestEcu(io) catch |e| {
        if (@as(anyerror, e) == error.SkipZigTest) return list.items;
        return e;
    };
    defer dir.close(io);
    for (upstream_seeds) |name| {
        const bytes = try dir.readFileAlloc(io, name, arena, .limited(sgbd.max_file_bytes));
        try list.append(arena, .{ .name = name, .bytes = bytes });
    }
    return list.items;
}

// The mutations.

/// The values a count or an offset is set to: 0, 1, around the file's length and the int32
/// edges.
fn edgeValues(len: usize) [8]u32 {
    const l: u32 = @truncate(len);
    return .{ 0, 1, l -% 1, l, l +% 1, 0x7FFFFFFF, 0x80000000, 0xFFFFFFFF };
}

/// A field of the seed a mutation sets: where it is, and whether it is stored XORed.
const Field = struct { at: usize, xored: bool, what: []const u8 };

/// The int32 fields of `seed` past the plain header that count something: the job count (0x88
/// says where; plain), the info length (0x90; plain), the table count (0x84; XORed) and each
/// table's column and row counts. None that the seed does not hold.
fn countFields(arena: Allocator, seed: []const u8) Allocator.Error![]const Field {
    var list: std.ArrayList(Field) = .empty;
    if (seed.len < sgbd.plain_header) return list.items;
    if (headerAt(seed, 0x88)) |at| try list.append(arena, .{ .at = at, .xored = false, .what = "the job count" });
    if (headerAt(seed, 0x90)) |at| try list.append(arena, .{ .at = at, .xored = false, .what = "the info length" });
    if (headerAt(seed, 0x84)) |at| {
        try list.append(arena, .{ .at = at, .xored = true, .what = "the table count" });
        const count = readInt(seed, at, true);
        var i: usize = 0;
        while (i < count and i < 64) : (i += 1) {
            const e = at + 4 + i * 0x50;
            if (e + 0x50 > seed.len) break;
            try list.append(arena, .{ .at = e + 0x48, .xored = true, .what = "a table's column count" });
            try list.append(arena, .{ .at = e + 0x4C, .xored = true, .what = "a table's row count" });
        }
    }
    return list.items;
}

/// The offset the header field at `field` holds, when an int32 fits there past the header.
fn headerAt(seed: []const u8, field: usize) ?usize {
    const v = std.mem.readInt(i32, seed[field..][0..4], .little);
    if (v < sgbd.plain_header or @as(usize, @intCast(v)) + 4 > seed.len) return null;
    return @intCast(v);
}

fn readInt(bytes: []const u8, at: usize, xored: bool) u32 {
    var buf: [4]u8 = bytes[at..][0..4].*;
    if (xored) {
        for (&buf) |*b| b.* ^= sgbd.xor;
    }
    return std.mem.readInt(u32, &buf, .little);
}

fn writeInt(bytes: []u8, at: usize, v: u32, xored: bool) void {
    std.mem.writeInt(u32, bytes[at..][0..4], v, .little);
    if (xored) {
        for (bytes[at..][0..4]) |*b| b.* ^= sgbd.xor;
    }
}

/// Every mutation of one seed, in this order: a truncation at every length from 0 to the plain
/// header (0xA0) and at 256 evenly spaced lengths after it; each 4-byte field of the plain
/// header (0x00 to 0x9C) set to each of `edgeValues`; the job count, the info length, the table
/// count and each table's column and row counts set to the same values; `random_bytes`
/// single-byte changes at random offsets to random values; `random_ints` random 4-byte
/// overwrites; and the seed's first half with another seed's second half. Each mutation is a slice of the iterator's buffer,
/// valid until the next.
pub const Mutations = struct {
    seed: []const u8,
    other: []const u8,
    random: std.Random,
    // The plan's 2,000 and 500, lowered for its time budget (the two survive tests under 20 s
    // in Debug): a random mutation mostly leaves the file runnable, so it costs a run of every
    // job, about 34 ms over all eleven seeds where a structured one mostly stops at the parse.
    // The fuzz targets (fuzz.zig) search the random edits instead.
    random_bytes: usize = 120,
    random_ints: usize = 30,
    fields: ?[]const Field = null,
    class: Class = .truncate_head,
    /// How many mutations of each class `next` has returned.
    yielded: [@typeInfo(Class).@"enum".fields.len]usize = @splat(0),
    i: usize = 0,
    buf: std.ArrayList(u8) = .empty,
    last: [96]u8 = undefined,
    last_len: usize = 0,

    pub const Class = enum { truncate_head, truncate_tail, header, counts, bytes, ints, splice, done };
    const tail_lengths = 256;

    pub fn init(seed: []const u8, other: []const u8, random: std.Random) Mutations {
        return .{ .seed = seed, .other = other, .random = random };
    }

    /// What the last mutation was, so that a failure can be rebuilt by hand.
    pub fn describeLast(self: *const Mutations) []const u8 {
        return self.last[0..self.last_len];
    }

    fn say(self: *Mutations, comptime fmt: []const u8, args: anytype) void {
        self.last_len = if (std.fmt.bufPrint(&self.last, fmt, args)) |t| t.len else |_| self.last.len;
    }

    fn copy(self: *Mutations, arena: Allocator, bytes: []const u8) Allocator.Error![]u8 {
        self.buf.clearRetainingCapacity();
        try self.buf.appendSlice(arena, bytes);
        return self.buf.items;
    }

    pub fn next(self: *Mutations, arena: Allocator) Allocator.Error!?[]const u8 {
        const out = try self.nextOfClass(arena) orelse return null;
        self.yielded[@intFromEnum(self.class)] += 1;
        return out;
    }

    /// The number of mutations of `class` returned so far.
    pub fn count(self: *const Mutations, class: Class) usize {
        return self.yielded[@intFromEnum(class)];
    }

    fn nextOfClass(self: *Mutations, arena: Allocator) Allocator.Error!?[]const u8 {
        const len = self.seed.len;
        while (true) {
            const i = self.i;
            self.i += 1;
            switch (self.class) {
                .truncate_head => if (i <= sgbd.plain_header and i <= len) {
                    self.say("truncated to {d} bytes", .{i});
                    return try self.copy(arena, self.seed[0..i]);
                },
                .truncate_tail => if (len > sgbd.plain_header and i < tail_lengths) {
                    const at = sgbd.plain_header + (i + 1) * (len - sgbd.plain_header) / (tail_lengths + 1);
                    self.say("truncated to {d} bytes", .{at});
                    return try self.copy(arena, self.seed[0..at]);
                },
                .header => if (len >= sgbd.plain_header and i < (sgbd.plain_header / 4) * 8) {
                    const field = (i / 8) * 4;
                    const v = edgeValues(len)[i % 8];
                    const out = try self.copy(arena, self.seed);
                    writeInt(out, field, v, false);
                    self.say("header field 0x{X:0>2} set to 0x{X}", .{ field, v });
                    return out;
                },
                .counts => {
                    const fields = self.fields orelse fields: {
                        const f = try countFields(arena, self.seed);
                        self.fields = f;
                        break :fields f;
                    };
                    if (i < fields.len * 8) {
                        const f = fields[i / 8];
                        const v = edgeValues(len)[i % 8];
                        const out = try self.copy(arena, self.seed);
                        writeInt(out, f.at, v, f.xored);
                        self.say("{s} at 0x{X} set to 0x{X}", .{ f.what, f.at, v });
                        return out;
                    }
                },
                .bytes => if (len > 0 and i < self.random_bytes) {
                    const at = self.random.uintLessThan(usize, len);
                    const v = self.random.int(u8);
                    const out = try self.copy(arena, self.seed);
                    out[at] = v;
                    self.say("byte 0x{X} set to 0x{X:0>2}", .{ at, v });
                    return out;
                },
                .ints => if (len >= 4 and i < self.random_ints) {
                    const at = self.random.uintLessThan(usize, len - 3);
                    const v = self.random.int(u32);
                    const out = try self.copy(arena, self.seed);
                    std.mem.writeInt(u32, out[at..][0..4], v, .little);
                    self.say("bytes 0x{X}..0x{X} set to 0x{X:0>8} (little-endian, as stored)", .{ at, at + 4, v });
                    return out;
                },
                .splice => if (i == 0) {
                    _ = try self.copy(arena, self.seed[0 .. len / 2]);
                    try self.buf.appendSlice(arena, self.other[self.other.len / 2 ..]);
                    self.say("the first {d} bytes, then the other seed's from 0x{X}", .{ len / 2, self.other.len / 2 });
                    return self.buf.items;
                },
                .done => return null,
            }
            self.class = @enumFromInt(@intFromEnum(self.class) + 1);
            self.i = 0;
        }
    }
};

const testing = std.testing;

test "every seed survives unmutated" {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    for (try seeds(testing.io, arena)) |s| try survive(testing.allocator, s.bytes);
}

test "every mutation of every seed is survived" {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const all = try seeds(testing.io, arena);
    var prng = std.Random.DefaultPrng.init(0x62696d6d);
    var n: usize = 0;
    for (all, 0..) |s, i| {
        var it: Mutations = .init(s.bytes, all[(i + 1) % all.len].bytes, prng.random());
        while (try it.next(arena)) |m| : (n += 1) survive(testing.allocator, m) catch |e| {
            std.debug.print("{s}: {s}\n", .{ s.name, it.describeLast() });
            return e;
        };
        // Every class ran on this seed, each as often as it should (every seed is longer than
        // the plain header and has a job table, an info section or a table index).
        errdefer std.debug.print("{s}: mutations by class {any}\n", .{ s.name, it.yielded });
        try testing.expect(s.bytes.len > sgbd.plain_header);
        try testing.expectEqual(sgbd.plain_header + 1, it.count(.truncate_head));
        try testing.expectEqual(Mutations.tail_lengths, it.count(.truncate_tail));
        try testing.expectEqual((sgbd.plain_header / 4) * 8, it.count(.header));
        const fields = (try countFields(arena, s.bytes)).len;
        try testing.expect(fields >= 2);
        try testing.expectEqual(fields * 8, it.count(.counts));
        try testing.expectEqual(it.random_bytes, it.count(.bytes));
        try testing.expectEqual(it.random_ints, it.count(.ints));
        try testing.expectEqual(1, it.count(.splice));
    }
    // 10,168 with upstream's five (8,507 structured; at the plan's 2,000 and 500 random ones a
    // seed, 36,018, for which the plan pinned 20,000; see Mutations).
    if (all.len > builder_seed_count) try testing.expect(n >= 10_000);
}

test "the seeds run: every job of each builder seed ends, and the counted fields are found" {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const all = try builderSeeds(arena);
    try testing.expectEqual(builder_seed_count, all.len);
    for (all) |s| {
        var diag: sgbd.Diagnostic = .{};
        const file = try sgbd.parse(arena, s.bytes, &diag);
        try testing.expect(file.jobs.len >= 2);
    }
    // mut_tables: the job count, the info length, the table count and both counts of each of
    // its three tables.
    try testing.expectEqual(3 + 3 * 2, (try countFields(arena, all[2].bytes)).len);
    var diag: sgbd.Diagnostic = .{};
    try testing.expectEqual(200, (try sgbd.parse(arena, all[5].bytes, &diag)).jobs.len);
}

test "an input that holds more than max_alloc is a finding, OverBudget" {
    var arena_state: std.heap.ArenaAllocator = .init(testing.allocator);
    defer arena_state.deinit();
    const seed = fixtures.fixCore(arena_state.allocator());
    try testing.expectError(error.OverBudget, surviveTo(testing.allocator, seed, .{ .max_alloc = 4096 }, .run));
    try surviveTo(testing.allocator, seed, .{}, .run);
}
