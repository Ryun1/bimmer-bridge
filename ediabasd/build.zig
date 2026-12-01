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
    // The policy itself, built in.
    mod.addAnonymousImport("policy_json", .{ .root_source_file = b.path("../policy/policy.json") });

    // Upstream's test SGBDs, read in place from the submodule by the SGBD reader's tests.
    const options = b.addOptions();
    options.addOption([]const u8, "test_ecu_dir", b.option([]const u8, "test_ecu_dir", "Folder of upstream's test SGBD files") orelse
        b.pathFromRoot("../third_party/ediabaslib/EdiabasLib/Test/Ecu"));
    mod.addOptions("build_options", options);

    const tests = b.addTest(.{ .root_module = mod });
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&b.addRunArtifact(tests).step);
}
