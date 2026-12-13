//! The telegram rule's allow-list, compiled in: policy/telegrams.json, validated and turned into
//! Zig source at build time (tools/gen_allowlist.zig). Nothing is read at run time.

/// The rule itself, re-exported so that users of this module (kline's frame gate) and the
/// list share one instance of its types.
pub const rule = @import("rule.zig");
const g = @import("allowlist");

pub const version = g.version;
/// The first 12 lower-case hex digits of the SHA-256 of policy/telegrams.json as built in.
pub const sha256_12: []const u8 = g.sha256_12;

const exact = blk: {
    var out: [g.exact.len]rule.Exact = undefined;
    for (g.exact, 0..) |e, i| out[i] = .{ .address = e.address, .data = e.data };
    const final = out;
    break :blk final;
};

pub const list = rule.AllowList{
    .read_services = &g.read_services,
    .default_session = g.default_session,
    .adapter_reads = &g.adapter_reads,
    .exact = &exact,
};

comptime {
    if (g.version != 2) @compileError("gate/src/rule.zig implements telegram rule version 2 only");
}
