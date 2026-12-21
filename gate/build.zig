//! gate/ is the telegram rule's source: src/rule.zig and the allow-list compiled from
//! ../policy/telegrams.json. libkline (kline/build.zig) builds its frame gate from them; this
//! build only tests them.
//!
//! zig build test        the tests, natively (the rule, its cases, the allow-list parser and its cases)
//! zig build             nothing to install; it says so
//!
//! The allow-list's single source is ../policy/telegrams.json: a build-time generator
//! validates it strictly and turns it into Zig source. A bad file fails the build.

const std = @import("std");

pub fn build(b: *std.Build) void {
    const host = b.graph.host;

    const telegrams_json = b.path("../policy/telegrams.json");
    const cases_json = b.path("../policy/cases/telegram-cases.json");

    // Build-time generator: policy/telegrams.json → allowlist.zig.
    const allowlist_json_mod = b.createModule(.{
        .root_source_file = b.path("src/allowlist_json.zig"),
        .target = host,
    });
    allowlist_json_mod.addAnonymousImport("telegrams_json", .{ .root_source_file = telegrams_json });
    const gen = b.addExecutable(.{
        .name = "gen_allowlist",
        .root_module = b.createModule(.{
            .root_source_file = b.path("tools/gen_allowlist.zig"),
            .target = host,
            .imports = &.{.{ .name = "allowlist_json", .module = allowlist_json_mod }},
        }),
    });
    gen.root_module.addAnonymousImport("telegrams_json", .{ .root_source_file = telegrams_json });
    const gen_run = b.addRunArtifact(gen);
    gen_run.expectExitCode(0);
    const allowlist_zig = gen_run.captureStdOut(.{ .basename = "allowlist.zig" });

    // Native tests.
    const test_mod = b.createModule(.{
        .root_source_file = b.path("src/tests.zig"),
        .target = host,
        .optimize = .Debug,
    });
    test_mod.addAnonymousImport("allowlist", .{ .root_source_file = allowlist_zig });
    test_mod.addAnonymousImport("telegram_cases_json", .{ .root_source_file = cases_json });
    test_mod.addAnonymousImport("telegrams_parse_cases_json", .{ .root_source_file = b.path("../policy/cases/telegrams-parse-cases.json") });
    test_mod.addAnonymousImport("telegrams_json", .{ .root_source_file = telegrams_json });
    const tests = b.addRunArtifact(b.addTest(.{ .root_module = test_mod }));
    tests.has_side_effects = true;
    const test_step = b.step("test", "Run the tests natively");
    test_step.dependOn(&tests.step);

    // Plain `zig build`: there is nothing to install.
    const nothing = b.allocator.create(std.Build.Step) catch @panic("OOM");
    nothing.* = std.Build.Step.init(.{ .id = .custom, .name = "nothing to install", .owner = b, .makeFn = sayNothingToInstall });
    b.getInstallStep().dependOn(nothing);
}

fn sayNothingToInstall(step: *std.Build.Step, options: std.Build.Step.MakeOptions) !void {
    _ = step;
    _ = options;
    std.debug.print("gate: nothing to install. `zig build test` runs the telegram rule's tests; libkline builds the rule in (kline/build.zig).\n", .{});
}
