const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});

    const mod = b.addModule("ediabasd", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
    });
    // Shared fixtures, also run by the C# tests (the C# result is the reference).
    mod.addAnonymousImport("win1252_cases", .{ .root_source_file = b.path("../policy/win1252-cases.json") });
    mod.addAnonymousImport("policy_cases", .{ .root_source_file = b.path("../policy/policy-cases.json") });
    mod.addAnonymousImport("policy_parse_cases", .{ .root_source_file = b.path("../policy/policy-parse-cases.json") });
    mod.addAnonymousImport("screen_cases", .{ .root_source_file = b.path("../policy/screen-cases.json") });
    // Upstream's opcode table, for the BEST/2 assembler that writes test SGBDs (src/testing).
    mod.addAnonymousImport("opcodes_json", .{ .root_source_file = b.path("../dev/golden/opcodes.json") });
    // The coverage golden files and their job list, read by the coverage record model's tests
    // (src/testing/coverage_model.zig); numeric-cases.json for System.Text.Json's text of a real.
    mod.addAnonymousImport("coverage_offline", .{ .root_source_file = b.path("../dev/golden/coverage-offline.jsonl") });
    mod.addAnonymousImport("coverage_replay", .{ .root_source_file = b.path("../dev/golden/coverage-replay.jsonl") });
    mod.addAnonymousImport("coverage_jobs", .{ .root_source_file = b.path("../dev/coverage/jobs.json") });
    mod.addAnonymousImport("numeric_cases", .{ .root_source_file = b.path("../dev/golden/numeric-cases.json") });
    // The .NET engine's level-3 trace of corpus a as a steps file, which the interpreter's
    // follower (src/testing/trace_follow.zig) holds the Zig run loop to.
    mod.addAnonymousImport("trace_offline_gz", .{ .root_source_file = b.path("../dev/golden/trace-offline.txt.gz") });
    // The policy itself, built in.
    mod.addAnonymousImport("policy_json", .{ .root_source_file = b.path("../policy/policy.json") });
    // For health: the release, and the telegram rule libkline's frame gate must match.
    mod.addAnonymousImport("version", .{ .root_source_file = b.path("../VERSION") });
    mod.addAnonymousImport("telegrams_json", .{ .root_source_file = b.path("../policy/telegrams.json") });
    // The cable layer, for health only: the cable's state, its holders and the gate's identity.
    // Nothing here opens the cable.
    const kline = b.dependency("kline", .{ .target = target, .optimize = optimize });
    mod.addImport("kline", kline.module("kline"));

    // Upstream's test SGBDs, read in place from the submodule by the SGBD reader's tests
    // (src/testing/ecu.zig). Without the folder those tests are skipped, unless
    // -Drequire_test_ecu=true: this checkout's suite command sets it (a CI, when there is one,
    // should too); a build only to install need not.
    const options = b.addOptions();
    options.addOption([]const u8, "test_ecu_dir", b.option([]const u8, "test_ecu_dir", "Folder of upstream's test SGBD files") orelse
        b.pathFromRoot("../third_party/ediabaslib/EdiabasLib/Test/Ecu"));
    options.addOption(bool, "require_test_ecu", b.option(bool, "require_test_ecu", "Fail, not skip, the tests that need upstream's test SGBDs when their folder is missing") orelse false);
    // This engine's own sources, scanned by the D1 test in src/root.zig.
    options.addOption([]const u8, "src_dir", b.pathFromRoot("src"));
    mod.addOptions("build_options", options);

    const tests = b.addTest(.{ .root_module = mod });
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&b.addRunArtifact(tests).step);

    const exe = b.addExecutable(.{
        .name = "ediabasd",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "ediabasd", .module = mod }},
        }),
    });

    // The CLI's tests run the compiled executable (not the installed one) as a child process.
    const cli_options = b.addOptions();
    cli_options.addOptionPath("exe_path", exe.getEmittedBin());
    const cli_tests = b.addTest(.{ .root_module = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = mod },
            .{ .name = "cli_options", .module = cli_options.createModule() },
        },
    }) });
    test_step.dependOn(&b.addRunArtifact(cli_tests).step);

    // No ediabasd is installed whose tests fail.
    const install_exe = b.addInstallArtifact(exe, .{});
    install_exe.step.dependOn(test_step);
    b.getInstallStep().dependOn(&install_exe.step);

    // The hand-assembled test SGBDs (src/testing/fixtures.zig), for the .NET engine to run as the
    // reference: zig-out/fixtures/Ecu. Never installed when a test fails.
    const fixtures_mod = b.createModule(.{
        .root_source_file = b.path("src/testing/fixtures.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{.{ .name = "ediabasd", .module = mod }},
    });
    // The .NET engine's trace of the fixtures, which the follower holds the Zig run loop to.
    fixtures_mod.addAnonymousImport("trace_fixtures_gz", .{ .root_source_file = b.path("../dev/golden/trace-fixtures.txt.gz") });
    test_step.dependOn(&b.addRunArtifact(b.addTest(.{ .root_module = fixtures_mod })).step);
    const fixtures_exe = b.addExecutable(.{ .name = "fixtures", .root_module = fixtures_mod });
    const write_fixtures = b.addRunArtifact(fixtures_exe);
    const fixtures_dir = write_fixtures.addOutputDirectoryArg("Ecu");
    const install_fixtures = b.addInstallDirectory(.{ .source_dir = fixtures_dir, .install_dir = .prefix, .install_subdir = "fixtures/Ecu" });
    install_fixtures.step.dependOn(test_step);
    b.step("fixtures", "Write the test SGBD fixtures to zig-out/fixtures/Ecu").dependOn(&install_fixtures.step);

    const run_cmd = b.addRunArtifact(exe);
    if (b.args) |args| run_cmd.addArgs(args);
    b.step("run", "Run ediabasd").dependOn(&run_cmd.step);
}
