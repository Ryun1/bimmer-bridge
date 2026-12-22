const std = @import("std");

pub fn build(b: *std.Build) void {
    const target = b.standardTargetOptions(.{});
    const optimize = b.standardOptimizeOption(.{});
    // Debug or ReleaseSafe only: ReleaseFast and ReleaseSmall take the bounds and overflow checks
    // out of the frame gate and of every parser of file and cable bytes (sweep M16).
    if (optimize == .ReleaseFast or optimize == .ReleaseSmall) @panic("this build is Debug or ReleaseSafe only (-Doptimize=ReleaseSafe for the car)");
    // -Dtest-filter=TEXT (repeatable): only the tests whose names contain TEXT, in every test root.
    // Every install waits for the tests, so with a filter no install is wired: `zig build`,
    // `fixtures`, `runner` and `replay` then install nothing.
    const test_filters = b.option([]const []const u8, "test-filter", "Run only the tests whose names contain this text (repeatable); installs nothing") orelse &.{};
    const installs = test_filters.len == 0;

    // Upstream's test SGBDs, read in place from the submodule by the SGBD reader's tests
    // (src/testing/ecu.zig). Without the folder those tests are skipped, unless
    // -Drequire_test_ecu=true: this checkout's suite command sets it (a CI, when there is one,
    // should too); a build only to install need not.
    const options = b.addOptions();
    options.addOption([]const u8, "test_ecu_dir", b.option([]const u8, "test_ecu_dir", "Folder of upstream's test SGBD files") orelse
        b.pathFromRoot("../third_party/ediabaslib/EdiabasLib/Test/Ecu"));
    options.addOption(bool, "require_test_ecu", b.option(bool, "require_test_ecu", "Fail, not skip, the tests that need upstream's test SGBDs when their folder is missing") orelse false);
    // This engine's own sources, scanned by the structure tests in src/structure_test.zig.
    options.addOption([]const u8, "src_dir", b.pathFromRoot("src"));
    // Corpus a's job list, the dev runner's default for `run --jobs` (src/dev/run_jobs.zig).
    options.addOption([]const u8, "coverage_jobs", b.pathFromRoot("../policy/cases/jobs/jobs.json"));

    // The C library: the interpreter's clock (src/interp/clock.zig) asks it for the local time
    // zone, as DateTime.Now is local time.
    const mod = b.addModule("ediabasd", .{
        .root_source_file = b.path("src/root.zig"),
        .target = target,
        .optimize = optimize,
        .link_libc = true,
    });
    const kline = addEngineImports(b, mod, target, optimize, options);

    const tests = b.addTest(.{ .filters = test_filters, .root_module = mod });
    const test_step = b.step("test", "Run unit tests");
    test_step.dependOn(&b.addRunArtifact(tests).step);
    // Every test but the dev runner's: what installing ediabasd and the fixtures waits for, so
    // that the default install step does not build ediabasd-run.
    const core_tests = b.step("core-tests", "Run the unit tests, without the dev runner's");
    core_tests.dependOn(&b.addRunArtifact(tests).step);

    // The device opener: the one module given libkline's device open, and given only to the
    // installed executable (src/structure_test.zig holds this file to that).
    const device_mod = b.createModule(.{
        .root_source_file = b.path("src/service/device.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = mod },
            .{ .name = "kline", .module = kline.module("kline") },
            .{ .name = "kline_device", .module = kline.module("kline_device") },
        },
    });
    // Its tests are not given the open: one that names it does not compile.
    const device_tests = b.addTest(.{ .filters = test_filters, .root_module = deviceTests(b, mod, kline, target, optimize) });
    test_step.dependOn(&b.addRunArtifact(device_tests).step);
    core_tests.dependOn(&b.addRunArtifact(device_tests).step);

    const exe = b.addExecutable(.{
        .name = "ediabasd",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/main.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{
                .{ .name = "ediabasd", .module = mod },
                .{ .name = "device", .module = device_mod },
            },
        }),
    });

    // The CLI's tests run the compiled executable (not the installed one) as a child process.
    // They are not given the device opener.
    const cli_options = b.addOptions();
    cli_options.addOptionPath("exe_path", exe.getEmittedBin());
    const cli_tests = b.addTest(.{ .filters = test_filters, .root_module = b.createModule(.{
        .root_source_file = b.path("src/main.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = mod },
            .{ .name = "cli_options", .module = cli_options.createModule() },
        },
    }) });
    test_step.dependOn(&b.addRunArtifact(cli_tests).step);
    core_tests.dependOn(&b.addRunArtifact(cli_tests).step);

    // No ediabasd is installed whose tests fail.
    const install_exe = b.addInstallArtifact(exe, .{});
    install_exe.step.dependOn(core_tests);
    if (installs) b.getInstallStep().dependOn(&install_exe.step);

    // The hand-assembled test SGBDs (src/testing/fixtures.zig), for the .NET engine to run as the
    // reference: zig-out/fixtures/Ecu. Never installed when a test fails.
    const fixtures_mod = b.createModule(.{
        .root_source_file = b.path("src/testing/fixtures.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{.{ .name = "ediabasd", .module = mod }},
    });
    // The .NET engine's trace of the fixtures, which the follower holds the Zig run loop to.
    fixtures_mod.addAnonymousImport("trace_fixtures_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-fixtures.txt.gz") });
    // The same on the capture interface, and its calls file: fix_iface's interface opcodes are
    // held to both (plan 3, task 8).
    fixtures_mod.addAnonymousImport("trace_fixtures_capture_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-fixtures-capture.txt.gz") });
    fixtures_mod.addAnonymousImport("fixtures_capture_calls", .{ .root_source_file = b.path("../policy/cases/golden/fixtures-capture-calls.jsonl") });
    // The same on an empty replay, from the fixtures' replay list: the live interface is held to
    // it (plan 4, task 9).
    fixtures_mod.addAnonymousImport("trace_fixtures_replay_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-fixtures-replay.txt.gz") });
    fixtures_mod.addAnonymousImport("fixture_jobs_replay", .{ .root_source_file = b.path("../policy/cases/jobs/fixture-jobs-replay.json") });
    // The fixtures' job list, for the results requests a steps file does not carry (plan 3, task 9).
    fixtures_mod.addAnonymousImport("fixture_jobs", .{ .root_source_file = b.path("../policy/cases/jobs/fixture-jobs.json") });
    // The .NET front's answers on the job fixtures: its screen cases, through the job service's
    // file-reading screen (plan 5, task 6).
    fixtures_mod.addAnonymousImport("job_cases", .{ .root_source_file = b.path("../policy/cases/golden/job-cases.json") });
    // The .NET gate screen's rows of the gate fixtures, which the Zig screen is held to (plan 4,
    // task 10).
    fixtures_mod.addAnonymousImport("gate_rows", .{ .root_source_file = b.path("../policy/cases/golden/gate-rows.jsonl") });
    const fixtures_tests = b.addRunArtifact(b.addTest(.{ .filters = test_filters, .root_module = fixtures_mod }));
    test_step.dependOn(&fixtures_tests.step);
    core_tests.dependOn(&fixtures_tests.step);
    const fixtures_exe = b.addExecutable(.{ .name = "fixtures", .root_module = fixtures_mod });
    const write_fixtures = b.addRunArtifact(fixtures_exe);
    const fixtures_dir = write_fixtures.addOutputDirectoryArg("Ecu");
    const install_fixtures = b.addInstallDirectory(.{ .source_dir = fixtures_dir, .install_dir = .prefix, .install_subdir = "fixtures/Ecu" });
    // -Dfixtures_untested=true writes the fixtures without waiting for the tests. It exists for
    // rewriting the golden files after a fixture changes: the fixtures' own follower test compares
    // fix_core.prg with the committed trace, so with the gate the new trace could never be written.
    // The .NET tests pass it only when BIMMER_WRITE_FIXTURES=1, and the next ordinary run gates again.
    const fixtures_untested = b.option(bool, "fixtures_untested", "Write the fixtures without running the tests first, for rewriting the golden files after a fixture changes") orelse false;
    if (!fixtures_untested) install_fixtures.step.dependOn(core_tests);
    const fixtures_step = b.step("fixtures", "Write the test SGBD fixtures to zig-out/fixtures/Ecu");
    if (installs) fixtures_step.dependOn(&install_fixtures.step);

    // policy/cases/golden/job-cases.json through the Zig front (src/testing/job_cases.zig): a test root of
    // its own, built with the fixtures folder written above (plan 5, task 10).
    const job_cases_options = b.addOptions();
    job_cases_options.addOptionPath("fixtures_ecu", fixtures_dir);
    const job_cases_mod = b.createModule(.{
        .root_source_file = b.path("src/testing/job_cases.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = mod },
            .{ .name = "job_cases_options", .module = job_cases_options.createModule() },
        },
    });
    job_cases_mod.addAnonymousImport("job_cases", .{ .root_source_file = b.path("../policy/cases/golden/job-cases.json") });
    const job_cases_tests = b.addRunArtifact(b.addTest(.{ .filters = test_filters, .root_module = job_cases_mod }));
    test_step.dependOn(&job_cases_tests.step);
    core_tests.dependOn(&job_cases_tests.step);

    // The dev runner, ediabasd-run (src/dev/run_main.zig): BESTDIS's listing in Zig, and the
    // interpreter followed against a steps file. Never installed by the default step; `zig build
    // runner` installs zig-out/dev/ediabasd-run once every test passes. Its CLI tests run the
    // compiled executable, as ediabasd's do.
    const runner = b.addExecutable(.{
        .name = "ediabasd-run",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/dev/run_main.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "ediabasd", .module = mod }},
        }),
    });
    const runner_options = b.addOptions();
    runner_options.addOptionPath("exe_path", runner.getEmittedBin());
    // The .NET engine's steps file of corpus a, which the CLI tests of `follow` hand the runner.
    runner_options.addOptionPath("trace_offline_gz", b.path("../policy/cases/golden/trace-offline.txt.gz"));
    // Every other committed trace, its job list and, for the fixtures, `zig build fixtures`'
    // folder (written here without waiting for the tests): `follow` must pass on each of them.
    runner_options.addOptionPath("trace_tail_offline_gz", b.path("../policy/cases/golden/trace-tail-offline.txt.gz"));
    runner_options.addOptionPath("trace_tail_capture_gz", b.path("../policy/cases/golden/trace-tail-capture.txt.gz"));
    runner_options.addOptionPath("trace_fixtures_gz", b.path("../policy/cases/golden/trace-fixtures.txt.gz"));
    runner_options.addOptionPath("trace_fixtures_capture_gz", b.path("../policy/cases/golden/trace-fixtures-capture.txt.gz"));
    runner_options.addOptionPath("trace_tail_replay_gz", b.path("../policy/cases/golden/trace-tail-replay.txt.gz"));
    runner_options.addOptionPath("trace_fixtures_replay_gz", b.path("../policy/cases/golden/trace-fixtures-replay.txt.gz"));
    runner_options.addOptionPath("coverage_jobs", b.path("../policy/cases/jobs/jobs.json"));
    runner_options.addOptionPath("tail_jobs", b.path("../policy/cases/jobs/tail-jobs.json"));
    runner_options.addOptionPath("fixture_jobs", b.path("../policy/cases/jobs/fixture-jobs.json"));
    runner_options.addOptionPath("fixture_jobs_replay", b.path("../policy/cases/jobs/fixture-jobs-replay.json"));
    runner_options.addOptionPath("fixtures_ecu", fixtures_dir);
    // The artifacts no test of their own reads by symbol: the CLI's test binary (its main.zig
    // cannot import the symbol check), the device opener's, and the fixtures executable, whose
    // module is its test's. The runner's tests hold them to the symbol check
    // (src/testing/symbols.zig).
    runner_options.addOptionPath("cli_tests_bin", cli_tests.getEmittedBin());
    runner_options.addOptionPath("device_tests_bin", device_tests.getEmittedBin());
    runner_options.addOptionPath("fixtures_exe", fixtures_exe.getEmittedBin());
    // The installed ediabasd, whose memset the runner's tests also read (src/libc_memset.zig).
    runner_options.addOptionPath("ediabasd_exe", exe.getEmittedBin());
    // The .NET engine's records (and calls) of each job list, which `run`'s are held to.
    runner_options.addOptionPath("coverage_offline", b.path("../policy/cases/golden/coverage-offline.jsonl"));
    runner_options.addOptionPath("fixtures_offline", b.path("../policy/cases/golden/fixtures-offline.jsonl"));
    runner_options.addOptionPath("fixtures_capture", b.path("../policy/cases/golden/fixtures-capture.jsonl"));
    runner_options.addOptionPath("fixtures_capture_calls", b.path("../policy/cases/golden/fixtures-capture-calls.jsonl"));
    runner_options.addOptionPath("tail_offline", b.path("../policy/cases/golden/tail-offline.jsonl"));
    runner_options.addOptionPath("tail_capture", b.path("../policy/cases/golden/tail-capture.jsonl"));
    runner_options.addOptionPath("tail_capture_calls", b.path("../policy/cases/golden/tail-capture-calls.jsonl"));
    // The same on an empty replay (plan 4, task 9).
    runner_options.addOptionPath("coverage_replay", b.path("../policy/cases/golden/coverage-replay.jsonl"));
    runner_options.addOptionPath("tail_replay", b.path("../policy/cases/golden/tail-replay.jsonl"));
    runner_options.addOptionPath("fixtures_replay", b.path("../policy/cases/golden/fixtures-replay.jsonl"));
    // `census concepts --rows` on upstream's five test SGBDs, which `init-census` is held to.
    runner_options.addOptionPath("init_rows", b.path("../policy/cases/golden/init-rows.jsonl"));
    // `gate-screen --rows` on the gate fixtures, which `ediabasd-run gate-screen` is held to.
    runner_options.addOptionPath("gate_rows", b.path("../policy/cases/golden/gate-rows.jsonl"));
    const runner_tests = b.addTest(.{ .filters = test_filters, .root_module = b.createModule(.{
        .root_source_file = b.path("src/dev/run_main.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = mod },
            .{ .name = "cli_options", .module = runner_options.createModule() },
        },
    }) });
    test_step.dependOn(&b.addRunArtifact(runner_tests).step);
    const install_runner = b.addInstallArtifact(runner, .{ .dest_dir = .{ .override = .{ .custom = "dev" } } });
    install_runner.step.dependOn(test_step);
    const runner_step = b.step("runner", "Install the dev runner to zig-out/dev/ediabasd-run");
    if (installs) runner_step.dependOn(&install_runner.step);

    // The Zig engine on a recording, ediabasd-replay (src/dev/replay_main.zig): the command line
    // of src/cli.zig with a recording for its cable. Never installed by the default step; `zig
    // build replay` installs zig-out/dev/ediabasd-replay once every test passes. Its CLI tests
    // run the compiled executable on the fixtures and job-cases.json's recordings.
    const replay_exe = b.addExecutable(.{
        .name = "ediabasd-replay",
        .root_module = b.createModule(.{
            .root_source_file = b.path("src/dev/replay_main.zig"),
            .target = target,
            .optimize = optimize,
            .imports = &.{.{ .name = "ediabasd", .module = mod }},
        }),
    });
    const replay_options = b.addOptions();
    replay_options.addOptionPath("exe_path", replay_exe.getEmittedBin());
    replay_options.addOptionPath("fixtures_ecu", fixtures_dir);
    const replay_tests_mod = b.createModule(.{
        .root_source_file = b.path("src/dev/replay_main.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = mod },
            .{ .name = "cli_options", .module = replay_options.createModule() },
        },
    });
    replay_tests_mod.addAnonymousImport("job_cases", .{ .root_source_file = b.path("../policy/cases/golden/job-cases.json") });
    const replay_tests = b.addRunArtifact(b.addTest(.{ .filters = test_filters, .root_module = replay_tests_mod }));
    test_step.dependOn(&replay_tests.step);
    const replay_step = b.step("replay", "Install the Zig replay build to zig-out/dev/ediabasd-replay");
    replay_step.dependOn(&replay_tests.step);
    const install_replay = b.addInstallArtifact(replay_exe, .{ .dest_dir = .{ .override = .{ .custom = "dev" } } });
    install_replay.step.dependOn(test_step);
    if (installs) replay_step.dependOn(&install_replay.step);

    // What no module but the device opener's can name: a file naming it, compiled with the very
    // imports of each module above, must fail to compile, with these errors and no other. A module
    // of this package that is not in this list is one src/structure_test.zig does not know. Not in
    // it: `device_mod`, which has the open by design; libkline does not publish `kline_core`, and
    // src/structure_test.zig holds what device.zig imports.
    const boundary = [_]Boundary{
        .{ .name = "engine", .module = mod, .kline = true },
        .{ .name = "device-tests", .module = device_tests.root_module, .kline = true, .engine = true },
        .{ .name = "main", .module = exe.root_module, .device = true, .engine = true },
        .{ .name = "main-tests", .module = cli_tests.root_module, .engine = true },
        .{ .name = "fixtures", .module = fixtures_mod, .engine = true },
        .{ .name = "job-cases", .module = job_cases_mod, .engine = true },
        .{ .name = "runner", .module = runner.root_module, .engine = true },
        .{ .name = "runner-tests", .module = runner_tests.root_module, .engine = true },
        .{ .name = "replay", .module = replay_exe.root_module, .engine = true },
        .{ .name = "replay-tests", .module = replay_tests_mod, .engine = true },
    };
    for (boundary) |m| {
        const refused = refusedBuild(b, m, target, optimize);
        test_step.dependOn(&refused.step);
        core_tests.dependOn(&refused.step);
    }

    const run_cmd = b.addRunArtifact(exe);
    if (b.args) |args| run_cmd.addArgs(args);
    // `zig build run` runs the tests first, as an install does (sweep M15). With -Dtest-filter it
    // runs only the filtered tests first.
    run_cmd.step.dependOn(core_tests);
    b.step("run", "Run ediabasd").dependOn(&run_cmd.step);

    // Compiles (does not run) the engine's tests for Linux, as kline's check-linux does: the
    // engine's own Linux branches (health reads /proc, config the XDG folders) and kline's, from
    // a Mac. scripts/linux-suite.sh runs them on Linux.
    const check_linux = b.step("check-linux", "Type-check the tests for x86_64 and aarch64 Linux");
    for ([_]std.Target.Cpu.Arch{ .x86_64, .aarch64 }) |arch| {
        const linux_target = b.resolveTargetQuery(.{ .cpu_arch = arch, .os_tag = .linux, .abi = .gnu });
        const linux_mod = b.createModule(.{
            .root_source_file = b.path("src/root.zig"),
            .target = linux_target,
            .optimize = optimize,
            .link_libc = true,
        });
        const linux_kline = addEngineImports(b, linux_mod, linux_target, optimize, options);
        const linux_tests = b.addTest(.{ .filters = test_filters, .root_module = linux_mod });
        check_linux.dependOn(&linux_tests.step);
        const linux_device_tests = b.addTest(.{ .filters = test_filters, .root_module = deviceTests(b, linux_mod, linux_kline, linux_target, optimize) });
        check_linux.dependOn(&linux_device_tests.step);
    }
}

/// A module of this package, and which of the modules a boundary keeps apart it is given.
const Boundary = struct {
    name: []const u8,
    module: *std.Build.Module,
    engine: bool = false,
    kline: bool = false,
    device: bool = false,
};

/// Compiles, with `m`'s own imports, a file that names every way to the cable `m` must not have,
/// each in a test of its own, and requires the compiler to refuse each by name: libkline's device
/// open and its device opener as modules, libkline's core, and through `kline` and the engine
/// module their members. A name that compiles (an import given to `m`, an export added to `kline`)
/// leaves its error out, and the step fails.
fn refusedBuild(b: *std.Build, m: Boundary, target: std.Build.ResolvedTarget, optimize: std.builtin.OptimizeMode) *std.Build.Step.Compile {
    var text: std.ArrayList(u8) = .empty;
    var errors: std.ArrayList([]const u8) = .empty;
    const oom = "out of memory";
    const modules = [_]struct { name: []const u8, given: bool }{
        .{ .name = "kline_device", .given = false },
        .{ .name = "kline_core", .given = false },
        .{ .name = "device", .given = m.device },
        .{ .name = "kline", .given = m.kline },
    };
    for (modules) |module| {
        if (module.given) continue;
        text.appendSlice(b.allocator, b.fmt("test {{ _ = @import(\"{s}\"); }}\n", .{module.name})) catch @panic(oom);
        errors.append(b.allocator, b.fmt(":?:?: error: no module named '{s}' available within module 'root'", .{module.name})) catch @panic(oom);
    }
    const Member = struct { given: bool, of: []const u8, member: []const u8, message: []const u8 };
    const members = [_]Member{
        .{ .given = m.kline, .of = "@import(\"kline\")", .member = "Port", .message = "root source file struct 'root' has no member named 'Port'" },
        .{ .given = m.kline, .of = "@import(\"kline\")", .member = "port", .message = "root source file struct 'root' has no member named 'port'" },
        .{ .given = m.kline, .of = "@import(\"kline\")", .member = "sys", .message = "root source file struct 'root' has no member named 'sys'" },
        .{ .given = m.kline, .of = "@import(\"kline\")", .member = "recording", .message = "root source file struct 'root' has no member named 'recording'" },
        .{ .given = m.kline, .of = "@import(\"kline\").gate", .member = "Refusal", .message = "struct 'root.gate' has no member named 'Refusal'" },
        .{ .given = m.kline, .of = "@import(\"kline\")", .member = "testing", .message = "root source file struct 'root' has no member named 'testing'" },
        .{ .given = m.kline, .of = "@import(\"kline\")", .member = "openDevice", .message = "root source file struct 'root' has no member named 'openDevice'" },
        .{ .given = m.kline, .of = "@import(\"kline\").session", .member = "openDevice", .message = "struct 'root.session' has no member named 'openDevice'" },
        .{ .given = m.kline, .of = "@import(\"kline\").Session", .member = "openDevice", .message = "struct 'session.Session' has no member named 'openDevice'" },
        .{ .given = m.engine, .of = "@import(\"ediabasd\")", .member = "device", .message = "root source file struct 'root' has no member named 'device'" },
        .{ .given = m.engine, .of = "@import(\"ediabasd\").service", .member = "device", .message = "struct 'root.service' has no member named 'device'" },
    };
    for (members) |member| {
        if (!member.given) continue;
        text.appendSlice(b.allocator, b.fmt("test {{ _ = {s}.{s}; }}\n", .{ member.of, member.member })) catch @panic(oom);
        errors.append(b.allocator, b.fmt(":?:?: error: {s}", .{member.message})) catch @panic(oom);
        errors.append(b.allocator, ":?:?: note: struct declared here") catch @panic(oom);
    }
    const file = b.addWriteFiles().add("refused.zig", text.items);
    const refused = b.addTest(.{
        .name = b.fmt("refused-{s}", .{m.name}),
        .root_module = b.createModule(.{ .root_source_file = file, .target = target, .optimize = optimize }),
    });
    for (m.module.import_table.keys(), m.module.import_table.values()) |name, module| refused.root_module.addImport(name, module);
    refused.expect_errors = .{ .exact = errors.items };
    return refused;
}

/// The device opener's test build: src/service/device.zig without `kline_device`.
fn deviceTests(
    b: *std.Build,
    engine: *std.Build.Module,
    kline: *std.Build.Dependency,
    target: std.Build.ResolvedTarget,
    optimize: std.builtin.OptimizeMode,
) *std.Build.Module {
    return b.createModule(.{
        .root_source_file = b.path("src/service/device.zig"),
        .target = target,
        .optimize = optimize,
        .imports = &.{
            .{ .name = "ediabasd", .module = engine },
            .{ .name = "kline", .module = kline.module("kline") },
        },
    });
}

/// The engine module's imports and options, the same for every target: the shared fixtures and
/// golden files, the built-in policy, and the cable layer built for that target, which it returns.
fn addEngineImports(
    b: *std.Build,
    mod: *std.Build.Module,
    target: std.Build.ResolvedTarget,
    optimize: std.builtin.OptimizeMode,
    options: *std.Build.Step.Options,
) *std.Build.Dependency {
    // Shared fixtures, also run by the C# tests (the C# result is the reference).
    mod.addAnonymousImport("win1252_cases", .{ .root_source_file = b.path("../policy/cases/win1252-cases.json") });
    mod.addAnonymousImport("policy_cases", .{ .root_source_file = b.path("../policy/cases/policy-cases.json") });
    mod.addAnonymousImport("policy_parse_cases", .{ .root_source_file = b.path("../policy/cases/policy-parse-cases.json") });
    mod.addAnonymousImport("screen_cases", .{ .root_source_file = b.path("../policy/cases/screen-cases.json") });
    // Upstream's opcode table, for the BEST/2 assembler that writes test SGBDs (src/testing).
    mod.addAnonymousImport("opcodes_json", .{ .root_source_file = b.path("../policy/cases/golden/opcodes.json") });
    // The coverage golden files and their job list, read by the coverage record model's tests
    // (src/testing/coverage_model.zig); numeric-cases.json for System.Text.Json's text of a real.
    mod.addAnonymousImport("coverage_offline", .{ .root_source_file = b.path("../policy/cases/golden/coverage-offline.jsonl") });
    mod.addAnonymousImport("coverage_replay", .{ .root_source_file = b.path("../policy/cases/golden/coverage-replay.jsonl") });
    mod.addAnonymousImport("coverage_jobs", .{ .root_source_file = b.path("../policy/cases/jobs/jobs.json") });
    mod.addAnonymousImport("numeric_cases", .{ .root_source_file = b.path("../policy/cases/golden/numeric-cases.json") });
    // What `coverage run`'s two JSON writers escape (System.Text.Json's relaxed and default
    // encoders), which the Zig record and calls writers take their tables from.
    mod.addAnonymousImport("json_escaping", .{ .root_source_file = b.path("../policy/cases/golden/json-escaping.txt") });
    // The fixtures' records, whose FILE_READ the file opcodes' test is held to
    // (src/interp/ops_files.zig).
    mod.addAnonymousImport("fixtures_offline", .{ .root_source_file = b.path("../policy/cases/golden/fixtures-offline.jsonl") });
    // The .NET engine's level-3 trace of corpus a as a steps file, which the interpreter's
    // follower (src/testing/trace_follow.zig) holds the Zig run loop to.
    mod.addAnonymousImport("trace_offline_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-offline.txt.gz") });
    // The same of the tail (policy/cases/jobs/tail-jobs.json), on offline and on capture (plan 3).
    mod.addAnonymousImport("trace_tail_offline_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-tail-offline.txt.gz") });
    mod.addAnonymousImport("trace_tail_capture_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-tail-capture.txt.gz") });
    // And on an empty replay, the live interface's (plan 4, task 9).
    mod.addAnonymousImport("trace_tail_replay_gz", .{ .root_source_file = b.path("../policy/cases/golden/trace-tail-replay.txt.gz") });
    // Every communication concept's answer from the .NET engine, which the link's parameter
    // tables are held to (src/testing/link_cases.zig, plan 4).
    mod.addAnonymousImport("concept_cases", .{ .root_source_file = b.path("../policy/cases/golden/concept-cases.json") });
    // The BMW-FAST and KWP2000* link cases from the .NET engine, which the link is held to by
    // strict replay (src/testing/link_cases.zig, plan 4).
    mod.addAnonymousImport("link_cases", .{ .root_source_file = b.path("../policy/cases/golden/link-cases.json") });
    // The tail's job list, which followJobs runs on the engine (plan 3, task 11).
    mod.addAnonymousImport("tail_jobs", .{ .root_source_file = b.path("../policy/cases/jobs/tail-jobs.json") });
    // BESTDIS's listings of upstream's five test SGBDs (their hashes and lengths), which the Zig
    // listing (src/dev/listing.zig) is held to.
    mod.addAnonymousImport("bestdis_listings", .{ .root_source_file = b.path("../policy/cases/golden/bestdis-listings.json") });
    // health's keys and folders for a given config, which the .NET engine's tests hold it to too.
    mod.addAnonymousImport("health_folders", .{ .root_source_file = b.path("../policy/cases/golden/health-folders.json") });
    // The job service's request cases (the reference's parser, by src/service/request.zig) and
    // what the reference's stdio front answers to each as a line (by the front's tests).
    mod.addAnonymousImport("request_cases", .{ .root_source_file = b.path("../policy/cases/golden/request-cases.json") });
    mod.addAnonymousImport("stdio_cases", .{ .root_source_file = b.path("../policy/cases/golden/stdio-cases.json") });
    // The reference's failure for every EDIABAS error code and the native ones (by
    // src/service/error_map.zig).
    mod.addAnonymousImport("error_cases", .{ .root_source_file = b.path("../policy/cases/golden/error-cases.json") });
    // The reference's service over a scripted engine: its shaping and screen cases, by
    // src/service/shaping.zig and job_screen.zig.
    mod.addAnonymousImport("service_cases", .{ .root_source_file = b.path("../policy/cases/golden/service-cases.json") });
    // The bytes the reference writes to latch.json and variants.json (by src/latch.zig and
    // src/variants.zig), and its job cases' latches and latched answers (by src/latch.zig).
    mod.addAnonymousImport("state_files_golden", .{ .root_source_file = b.path("../policy/cases/golden/state-files.json") });
    mod.addAnonymousImport("job_cases", .{ .root_source_file = b.path("../policy/cases/golden/job-cases.json") });
    // The latch file the Mac server writes, and the engines' words for it (by src/latch.zig).
    mod.addAnonymousImport("mac_latch", .{ .root_source_file = b.path("../policy/cases/golden/mac-latch.json") });
    // The policy itself, built in.
    mod.addAnonymousImport("policy_json", .{ .root_source_file = b.path("../policy/policy.json") });
    // For health: the release, and the telegram rule libkline's frame gate must match.
    mod.addAnonymousImport("version", .{ .root_source_file = b.path("../VERSION") });
    mod.addAnonymousImport("telegrams_json", .{ .root_source_file = b.path("../policy/telegrams.json") });
    // The cable layer's gated surface: the link's session, and for health the cable's state, its
    // holders and the gate's identity. The device open is not in it (`kline_device`, above).
    const kline = b.dependency("kline", .{ .target = target, .optimize = optimize });
    mod.addImport("kline", kline.module("kline"));

    mod.addOptions("build_options", options);
    return kline;
}
