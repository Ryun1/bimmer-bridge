//! The fuzz targets of the mutation pass (publish plan, task 9): three std.testing.fuzz tests
//! whose inputs are a seed (mutate.seeds) and a short list of edits drawn from a
//! std.testing.Smith. Each applies the edits and holds the result to mutate.surviveTo, which
//! is the property the mutation tests check, up to its own stage: `fuzz sgbd.parse` the
//! describe-time reader, `fuzz container.open` the run-time open as well, `fuzz every job` every
//! job run as well.
//!
//! In an ordinary `zig build test` each target runs its corpus once (every seed, unedited) and
//! the empty input. `zig build test -Doptimize=ReleaseSafe -Dtest-filter="fuzz every job"
//! --fuzz=30K` searches, one target at a time (README, "Mutation and fuzzing").
//! An input is drawn as: the seed's index; then, until the Smith says the list ends (at most
//! `max_edits`), an edit: its kind, then its offset and value.

const std = @import("std");
const mutate = @import("mutate.zig");
const Smith = std.testing.Smith;
const Allocator = std.mem.Allocator;

/// The most edits one input makes.
const max_edits = 8;

const Context = struct { seeds: []const mutate.Seed, stage: mutate.Stage };

const Edit = enum(u8) { byte, int, truncate, header };

/// A value for a 4-byte field: half the time one of the edges mutate.zig uses (0, 1, around
/// the length, the int32 edges), else any.
fn fieldValue(smith: *Smith, len: usize) u32 {
    if (smith.boolWeighted(1, 1)) {
        const l: u32 = @truncate(len);
        const edges = [_]u32{ 0, 1, l -% 1, l, l +% 1, 0x7FFFFFFF, 0x80000000, 0xFFFFFFFF };
        return edges[smith.index(edges.len)];
    }
    return smith.value(u32);
}

/// The seed the Smith names, with its edits applied, in `gpa`.
fn draw(gpa: Allocator, seeds: []const mutate.Seed, smith: *Smith) Allocator.Error![]u8 {
    const seed = seeds[smith.index(seeds.len)];
    var bytes = try gpa.dupe(u8, seed.bytes);
    var n: usize = 0;
    while (n < max_edits and !smith.eosWeightedSimple(3, 1)) : (n += 1) {
        const len = bytes.len;
        switch (smith.value(Edit)) {
            .byte => if (len > 0) {
                bytes[smith.index(len)] = smith.value(u8);
            },
            .int => if (len >= 4) {
                std.mem.writeInt(u32, bytes[smith.index(len - 3)..][0..4], fieldValue(smith, len), .little);
            },
            .truncate => bytes = try gpa.realloc(bytes, smith.index(len + 1)),
            .header => if (len >= 0xA0) {
                std.mem.writeInt(u32, bytes[smith.index(0xA0 / 4) * 4 ..][0..4], fieldValue(smith, len), .little);
            },
        }
    }
    return bytes;
}

fn testOne(ctx: Context, smith: *Smith) anyerror!void {
    const gpa = std.testing.allocator;
    const bytes = try draw(gpa, ctx.seeds, smith);
    defer gpa.free(bytes);
    try mutate.surviveTo(gpa, bytes, .{}, ctx.stage);
}

/// One input per seed, unedited: its index as the Smith reads an int (8 bytes, little-endian),
/// then the end of the edit list.
fn corpus(arena: Allocator, n: usize) Allocator.Error![]const []const u8 {
    const out = try arena.alloc([]const u8, n);
    for (out, 0..) |*entry, i| {
        const bytes = try arena.alloc(u8, 9);
        std.mem.writeInt(u64, bytes[0..8], i, .little);
        bytes[8] = 1;
        entry.* = bytes;
    }
    return out;
}

fn fuzzStage(stage: mutate.Stage) !void {
    // Not std.testing.allocator: the fuzzer gives each input a fresh one and checks it for leaks.
    var arena_state: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const seeds = try mutate.seeds(std.testing.io, arena);
    try std.testing.fuzz(Context{ .seeds = seeds, .stage = stage }, testOne, .{ .corpus = try corpus(arena, seeds.len) });
}

test "fuzz sgbd.parse" {
    try fuzzStage(.parse);
}

test "fuzz container.open" {
    try fuzzStage(.open);
}

test "fuzz every job" {
    try fuzzStage(.run);
}

test "draw: an input of only a seed index is that seed unedited; edits apply in order" {
    var arena_state: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena_state.deinit();
    const seeds = try mutate.builderSeeds(arena_state.allocator());
    const inputs = try corpus(arena_state.allocator(), seeds.len);
    for (seeds, inputs) |s, input| {
        var smith: Smith = .{ .in = input };
        const got = try draw(std.testing.allocator, seeds, &smith);
        defer std.testing.allocator.free(got);
        try std.testing.expectEqualSlices(u8, s.bytes, got);
    }
    // Seed 1, then a truncation to 5 bytes, then the end.
    var in: [8 + 1 + 8 + 8 + 1]u8 = undefined;
    std.mem.writeInt(u64, in[0..8], 1, .little);
    in[8] = 0;
    std.mem.writeInt(u64, in[9..17], @intFromEnum(Edit.truncate), .little);
    std.mem.writeInt(u64, in[17..25], 5, .little);
    in[25] = 1;
    var smith: Smith = .{ .in = &in };
    const got = try draw(std.testing.allocator, seeds, &smith);
    defer std.testing.allocator.free(got);
    try std.testing.expectEqualSlices(u8, seeds[1].bytes[0..5], got);
}
