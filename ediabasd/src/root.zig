//! ediabasd: the Zig engine's read-only layers.

pub const api = @import("api.zig");
pub const audit = @import("audit.zig");
pub const cli = @import("cli.zig");
pub const config = @import("config.zig");
pub const describe = @import("describe.zig");
pub const ecu_folder = @import("ecu_folder.zig");
pub const front = @import("front.zig");
pub const health = @import("health.zig");
pub const latch = @import("latch.zig");
pub const pattern = @import("pattern.zig");
pub const policy = @import("policy.zig");
pub const screen = @import("screen.zig");
pub const sgbd = @import("sgbd.zig");
pub const state_files = @import("state_files.zig");
pub const stdio = @import("stdio.zig");
pub const variants = @import("variants.zig");
pub const win1252 = @import("win1252.zig");
pub const shared_log = @import("shared_log.zig");
/// A `memset` in place of compiler_rt's byte loop, on macOS and Linux (src/libc_memset.zig):
/// referenced here so that every executable and test binary built on this module links it.
pub const libc_memset = @import("libc_memset.zig");

comptime {
    _ = libc_memset;
}

/// The job service: what a job or jobs request is turned into before it runs, the screen it
/// passes before it runs, what an engine error is answered with, and how its results are
/// answered.
pub const service = struct {
    pub const request = @import("service/request.zig");
    pub const error_map = @import("service/error_map.zig");
    pub const job_screen = @import("service/job_screen.zig");
    pub const shaping = @import("service/shaping.zig");
    pub const runner = @import("service/runner.zig");
    pub const service = @import("service/service.zig");
    pub const cable = @import("service/cable.zig");
    pub const engine_runner = @import("service/engine_runner.zig");
};

/// The device opener (plan 5, task 15): the installed binary's cable, and the one file that
/// names libkline's device open. A declaration of its own so that src/main.zig, which names
/// only this module's top-level members, can name it.
pub const device = @import("service/device.zig");

/// The BEST/2 interpreter: reached from tests, the dev runner, and the job service's files
/// (service/), which the front builds; the installed binary runs it on the device.
pub const interp = struct {
    pub const container = @import("interp/container.zig");
    pub const engine = @import("interp/engine.zig");
    pub const errors = @import("interp/errors.zig");
    pub const files = @import("interp/files.zig");
    pub const host = @import("interp/host.zig");
    pub const iface = @import("interp/iface.zig");
    pub const iface_capture = @import("interp/iface_capture.zig");
    pub const iface_offline = @import("interp/iface_offline.zig");
    pub const machine = @import("interp/machine.zig");
    pub const numbers = @import("interp/numbers.zig");
    pub const operand = @import("interp/operand.zig");
    pub const ops_args = @import("interp/ops_args.zig");
    pub const ops_arith = @import("interp/ops_arith.zig");
    pub const ops_convert = @import("interp/ops_convert.zig");
    pub const ops_core = @import("interp/ops_core.zig");
    pub const clock = @import("interp/clock.zig");
    pub const ops_env = @import("interp/ops_env.zig");
    pub const ops_files = @import("interp/ops_files.zig");
    pub const ops_iface = @import("interp/ops_iface.zig");
    pub const ops_results = @import("interp/ops_results.zig");
    pub const ops_string = @import("interp/ops_string.zig");
    pub const ops_tables = @import("interp/ops_tables.zig");
    pub const props = @import("interp/props.zig");
    pub const results = @import("interp/results.zig");
    pub const tables = @import("interp/tables.zig");
    pub const run = @import("interp/run.zig");
    pub const trace = @import("interp/trace.zig");
    pub const vjobs = @import("interp/vjobs.zig");
};

/// The link: what an SGBD's interface opcodes say to the cable, ported from EdiabasLib's
/// EdInterfaceObd, and the live interface that puts it behind the interpreter's interface table.
/// Reached from tests and from the job service's engine runner (service/engine_runner.zig),
/// which the front builds on the cable it is given (main.zig gives the device,
/// service/device.zig); with the recording opener under testing/ and the device opener, the
/// only code that names libkline's session.
pub const link = struct {
    pub const live = @import("link/live.zig");
    pub const obd = @import("link/obd.zig");
    pub const params = @import("link/params.zig");
};

/// Developer tools, reached only from tests and the dev runner (src/dev/run_main.zig).
pub const dev = struct {
    pub const gate_screen = @import("dev/gate_screen.zig");
    pub const init_census = @import("dev/init_census.zig");
    pub const listing = @import("dev/listing.zig");
    pub const run_jobs = @import("dev/run_jobs.zig");
};

/// Test helpers: the writers of test SGBD files (for tests and src/testing/fixtures.zig), the
/// coverage record model the golden files are read with, the opener of upstream's test SGBDs,
/// the reader of the link's golden files, the only opener of a recording in place of the
/// cable, and the scripted runner the job service's cases run on.
pub const testing = struct {
    pub const best_asm = @import("testing/best_asm.zig");
    pub const cable_rig = @import("testing/cable_rig.zig");
    pub const coverage_model = @import("testing/coverage_model.zig");
    pub const ecu = @import("testing/ecu.zig");
    pub const link_cases = @import("testing/link_cases.zig");
    pub const no_files = @import("testing/no_files.zig");
    pub const replay = @import("testing/replay.zig");
    pub const scripted_runner = @import("testing/scripted_runner.zig");
    pub const sgbd_builder = @import("testing/sgbd_builder.zig");
    pub const symbols = @import("testing/symbols.zig");
    pub const trace_follow = @import("testing/trace_follow.zig");
};

const std = @import("std");

test {
    std.testing.refAllDecls(@This());
    std.testing.refAllDecls(testing);
    std.testing.refAllDecls(interp);
    std.testing.refAllDecls(link);
    std.testing.refAllDecls(dev);
    std.testing.refAllDecls(service);
    // link/obd.zig's tests, in a file of their own (m3-results section 37, task 5 Minor 6).
    _ = @import("link/obd_test.zig");
    // The structure tests: what the package's sources may name, import and build.
    _ = @import("structure_test.zig");
}
