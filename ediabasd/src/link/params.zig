//! L1, the parameter tables: a communication-parameter block (what an SGBD's xsetpar hands the
//! interface) read as upstream's CommParameter setter reads it (EdInterfaceObd.cs:390, `Obd:`
//! below; EdiabasLib at the pinned commit). BMW-FAST (0x010F) and KWP2000* (0x010D) give their
//! parameters; every other concept gives the answer EdiabasLib gives on this cable, except D-CAN
//! (decision J). Only the checks that decide the answer are ported, not the other concepts'
//! transports.
//!
//! The block is input (it comes from an SGBD file). Upstream reads each element as a `uint` and
//! casts the numeric parameters to `int`: an element above 0x7FFFFFFF is the negative number that
//! cast makes, and is held as such (`int` below); nothing here refuses or clamps it. The guards
//! the .NET binding adds on top (KlineTransport.SetConfig's baud <= 0, the clamps of the
//! inter-byte time and the receive timeouts) are not the setter's and are not here (ruling
//! P4-F7: the link, task 4, ports them).
//!
//! What this cable is, as upstream sees it: `HasAdapterEcho` is true (the K-line cable echoes
//! every byte sent), `EdicSimulation` is false, and `DisabledConceptsList` is null (the binding
//! sets no `ObdDisabledConcepts`), so the disabled-concepts check (Obd:483) refuses nothing.
//! `parse` takes no session and makes no call: what is declared to libkline, and when, is the
//! link's (task 4).

const std = @import("std");
const errors = @import("../interp/errors.zig");

/// The two concepts this engine has a transport for, by upstream's number.
pub const Concept = enum(u32) { kwp2000_star = 0x010D, bmw_fast = 0x010F };

/// The line's parity (upstream's SerialParity: None for BMW-FAST, Even for KWP2000*). Eight data
/// bits and one stop bit for both (`dataBits = 8`, Obd:478).
pub const Parity = enum { none, even };

/// EvalChecksumPar, Obd:3013: bit 0 clear is ParChecksumByUser, bit 1 set is ParChecksumNoCheck;
/// every other bit is ignored. The setter clears both first (Obd:438), so a block without the
/// flags element has both false.
pub const Checksum = struct { by_user: bool = false, no_check: bool = false };

/// The Par* fields the setter fills (Obd:390), and the line it asks for. Every number is
/// upstream's `int`, the element's 32 bits as `(int)` reinterprets them (ruling P4-F7); times in
/// milliseconds.
pub const Params = struct {
    concept: Concept,
    /// `baudRate = (int)CommParameterProtected[1]`. 0 or negative is passed on as it is: the
    /// binding's SetConfig refuses it before libkline is called (KlineTransport.cs:297), which
    /// is the link's to port (P4-F7), not the setter's.
    baud: i32,
    parity: Parity,
    /// The DTR state the setter puts on the line, `stateDtr` (Obd:817): HasAdapterEcho, so on for
    /// BMW-FAST; left false for KWP2000*. (ParSendSetDtr, the DTR pulse during a send, is
    /// `!HasAdapterEcho` for both, Obd:797 and :824: false on this cable, so it is not held.)
    /// RTS is always off (`stateRts`, Obd:481).
    dtr: bool,
    timeout_std: i32,
    regen_time: i32,
    timeout_tel_end: i32,
    /// ParInterbyteTime: element 5 for KWP2000*; 0 for BMW-FAST (the setter's reset, Obd:425).
    interbyte_time: i32,
    retry_nr78: i32,
    timeout_nr78: i32,
    checksum: Checksum,
};

/// The setter threw a .NET exception (not an EDIABAS error).
pub const Failed = struct {
    /// .NET's message for the exception.
    exception: []const u8,
    /// The state the setter had written when it threw, which upstream keeps: ParTransmitFunc is
    /// the concept's, and the fields the setter assigned before the throw hold their values;
    /// the rest hold the setter's reset (0, checksum flags false). `baud`, `parity` and `dtr` are
    /// what the setter had computed: it threw before the line call, so none of them was applied,
    /// and no line, DTR or RTS call is made.
    left: Params,
};

pub const Parsed = union(enum) {
    params: Params,
    /// SetError(code) and nothing more: the line is not touched.
    raise: errors.Code,
    /// A concept EdiabasLib has a transport for and this engine does not, which the gate refuses
    /// (DS1 0x0005, DS2 0x0006, KWP2000 BMW 0x010C, with a block that passes the setter's own
    /// checks): the setter goes on to the line, which the latched session refuses (IFH-0041).
    upstream_only,
    /// The setter threw: the 7-value KWP2000* block (Obd:795 reads index 7).
    failed: Failed,
};

/// .NET's IndexOutOfRangeException message (as in src/interp/ops_core.zig).
const index_out_of_range = "Index was outside the bounds of the array.";

/// Upstream's `(int)` of a `uint` element: the same 32 bits, signed.
fn int(element: u32) i32 {
    return @bitCast(element);
}

/// The CommParameter setter, Obd:390 to :851 (its answer; the line calls after the switch,
/// Obd:869 on, are the link's). The reset of every Par* field (Obd:413-455) is `Params`' and
/// `Failed.left`'s starting values.
pub fn parse(block: []const u32) Parsed {
    // Obd:462: "Parameter length too short".
    if (block.len < 1) return .{ .raise = errors.ifh_0041 };
    // Obd:476: `uint concept`, all 32 bits; a value above 0xFFFF reaches the default branch.
    return switch (block[0]) {
        // Raw (EDIC), Obd:497: not in EDIC simulation.
        0x0000 => .{ .raise = errors.ifh_0014 },
        // Concepts 1 to 3, Obd:561, :596, :633: only with an adapter that does not echo.
        0x0001, 0x0002, 0x0003 => .{ .raise = errors.ifh_0006 },
        0x0005, 0x0006 => ds1Ds2(block),
        // KWP2000 standard, Obd:711: not implemented upstream.
        0x010B => .{ .raise = errors.ifh_0014 },
        0x010C => kwp2000Bmw(block),
        0x010D => kwp2000Star(block),
        0x010F => bmwFast(block),
        // D-CAN, Obd:828: upstream has a transport (it would accept a block of 30 or more);
        // this engine has none and answers IFH-0014 for every D-CAN block (decision J).
        0x0110 => .{ .raise = errors.ifh_0014 },
        // Obd:847: "Concept not implemented".
        else => .{ .raise = errors.ifh_0014 },
    };
}

/// DS1 and DS2, Obd:672: the checks that decide the answer. EvalChecksumPar (element 9, when
/// there are 10 or more) never refuses.
fn ds1Ds2(block: []const u32) Parsed {
    if (block.len < 8) return .{ .raise = errors.ifh_0041 };
    return .upstream_only;
}

/// KWP2000 BMW, Obd:716: the checks that decide the answer. The two telegram lengths are compared
/// as upstream's `int`: an element above 0x7FFFFFFF is negative and passes.
fn kwp2000Bmw(block: []const u32) Parsed {
    if (block.len < 33) return .{ .raise = errors.ifh_0041 };
    // ParTesterPresentTelLen, Obd:742; the copy of its bytes reads at most index 20.
    if (int(block[9]) > 11) return .{ .raise = errors.ifh_0041 };
    // ParStartCommTelLen, Obd:754; the copy reads at most index 32.
    if (int(block[21]) > 11) return .{ .raise = errors.ifh_0041 };
    return .upstream_only;
}

/// KWP2000*, Obd:774. Upstream checks for 7 elements (Obd:775) and reads index 7 (Obd:795): a
/// block of exactly 7 throws there, after the transmit function and the four timeouts before it
/// are set (copied as `failed`).
fn kwp2000Star(block: []const u32) Parsed {
    if (block.len < 7) return .{ .raise = errors.ifh_0041 };
    var p: Params = .{
        .concept = .kwp2000_star,
        .baud = 0,
        .parity = .even,
        .dtr = false,
        .timeout_std = 0,
        .regen_time = 0,
        .timeout_tel_end = 0,
        .interbyte_time = 0,
        .retry_nr78 = 0,
        .timeout_nr78 = 0,
        .checksum = .{},
    };
    if (block.len >= 22) p.checksum = evalChecksumPar(block[21]);
    p.baud = int(block[1]);
    p.timeout_std = int(block[2]);
    p.regen_time = int(block[3]);
    p.timeout_tel_end = int(block[4]);
    p.interbyte_time = int(block[5]);
    if (block.len < 8) return .{ .failed = .{ .exception = index_out_of_range, .left = p } };
    p.timeout_nr78 = int(block[7]);
    p.retry_nr78 = int(block[6]);
    return .{ .params = p };
}

/// BMW-FAST, Obd:801.
fn bmwFast(block: []const u32) Parsed {
    if (block.len < 7) return .{ .raise = errors.ifh_0041 };
    return .{ .params = .{
        .concept = .bmw_fast,
        .baud = int(block[1]),
        .parity = .none,
        .dtr = true,
        .timeout_std = int(block[2]),
        .regen_time = int(block[3]),
        .timeout_tel_end = int(block[4]),
        .interbyte_time = 0,
        .retry_nr78 = int(block[5]),
        .timeout_nr78 = int(block[6]),
        .checksum = if (block.len >= 8) evalChecksumPar(block[7]) else .{},
    } };
}

/// EvalChecksumPar, Obd:3013. Upstream returns true for every value, so the setter's
/// `if (!EvalChecksumPar(...)) SetError(IFH_0041)` never refuses.
fn evalChecksumPar(value: u32) Checksum {
    return .{ .by_user = value & 0x01 == 0, .no_check = value & 0x02 != 0 };
}

// Tests

const testing = std.testing;

const fast_block = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000 };
const kwp_block = [_]u32{ 0x010D, 9600, 1200, 20, 10, 5, 2, 5000 };

test "parse: BMW-FAST reads baud, TimeoutStd, Regen, TelEnd, RetryNr78, TimeoutNr78 from 1 to 6; 8N1, DTR on, no inter-byte time" {
    // Each element distinct, so a swapped index shows.
    const p = parse(&.{ 0x010F, 115200, 1201, 21, 11, 3, 5001 }).params;
    try testing.expectEqual(Concept.bmw_fast, p.concept);
    try testing.expectEqual(115200, p.baud);
    try testing.expectEqual(1201, p.timeout_std);
    try testing.expectEqual(21, p.regen_time);
    try testing.expectEqual(11, p.timeout_tel_end);
    try testing.expectEqual(3, p.retry_nr78);
    try testing.expectEqual(5001, p.timeout_nr78);
    try testing.expectEqual(Parity.none, p.parity);
    try testing.expect(p.dtr);
    try testing.expectEqual(0, p.interbyte_time);
    // No flags element: both flags as the setter's reset leaves them.
    try testing.expectEqual(Checksum{}, p.checksum);
    // Elements past the flags are not read.
    try testing.expectEqual(parse(&(fast_block ++ [_]u32{1})), parse(&(fast_block ++ [_]u32{ 1, 0xFFFFFFFF, 7 })));
    // Shorter than 7: IFH-0041, from the empty block up.
    for (0..fast_block.len) |n| try testing.expectEqual(Parsed{ .raise = errors.ifh_0041 }, parse(fast_block[0..n]));
}

test "parse: KWP2000* reads TimeoutStd 2, Regen 3, TelEnd 4, Interbyte 5, RetryNr78 6, TimeoutNr78 7; 8E1, DTR off" {
    const p = parse(&.{ 0x010D, 9601, 1201, 21, 11, 6, 3, 5001 }).params;
    try testing.expectEqual(Concept.kwp2000_star, p.concept);
    try testing.expectEqual(9601, p.baud);
    try testing.expectEqual(1201, p.timeout_std);
    try testing.expectEqual(21, p.regen_time);
    try testing.expectEqual(11, p.timeout_tel_end);
    try testing.expectEqual(6, p.interbyte_time);
    try testing.expectEqual(3, p.retry_nr78);
    try testing.expectEqual(5001, p.timeout_nr78);
    try testing.expectEqual(Parity.even, p.parity);
    try testing.expect(!p.dtr);
    try testing.expectEqual(Checksum{}, p.checksum);
    // Shorter than 7: IFH-0041.
    for (0..7) |n| try testing.expectEqual(Parsed{ .raise = errors.ifh_0041 }, parse(kwp_block[0..n]));
    // 8 to 21 elements: no flags read (they are element 21).
    var long: [21]u32 = @splat(0xFFFFFFFF);
    @memcpy(long[0..kwp_block.len], &kwp_block);
    for (8..22) |n| try testing.expectEqual(Checksum{}, parse(long[0..n]).params.checksum);
}

test "parse: a KWP2000* block of exactly 7 fails, as upstream's read of index 7 throws" {
    // Obd:775 checks for 7 elements; Obd:795 reads index 7 (ParTimeoutNr78) and throws
    // IndexOutOfRangeException, after ParTransmitFunc and the four timeouts before it are set.
    const f = parse(kwp_block[0..7]).failed;
    try testing.expectEqualStrings("Index was outside the bounds of the array.", f.exception);
    try testing.expectEqual(Params{
        .concept = .kwp2000_star,
        .baud = 9600,
        .parity = .even,
        .dtr = false,
        .timeout_std = 1200,
        .regen_time = 20,
        .timeout_tel_end = 10,
        .interbyte_time = 5,
        // Obd:795 threw before :796: RetryNr78 keeps the reset too.
        .retry_nr78 = 0,
        .timeout_nr78 = 0,
        .checksum = .{},
    }, f.left);
}

test "parse: checksum flags: bit 0 clear is by-user, bit 1 set is no-check, every other bit ignored, never refused" {
    // Ruling P4-F5: EvalChecksumPar (Obd:3013) returns true for every value.
    const cases = [_]struct { flags: u32, want: Checksum }{
        .{ .flags = 0, .want = .{ .by_user = true, .no_check = false } },
        .{ .flags = 1, .want = .{ .by_user = false, .no_check = false } },
        .{ .flags = 2, .want = .{ .by_user = true, .no_check = true } },
        .{ .flags = 3, .want = .{ .by_user = false, .no_check = true } },
        .{ .flags = 4, .want = .{ .by_user = true, .no_check = false } },
        .{ .flags = 0xFFFFFFFC, .want = .{ .by_user = true, .no_check = false } },
        .{ .flags = 0xFFFFFFFF, .want = .{ .by_user = false, .no_check = true } },
    };
    var kwp: [22]u32 = @splat(0);
    @memcpy(kwp[0..kwp_block.len], &kwp_block);
    for (cases) |c| {
        // BMW-FAST: element 7.
        try testing.expectEqual(c.want, parse(&(fast_block ++ [_]u32{c.flags})).params.checksum);
        // KWP2000*: element 21.
        kwp[21] = c.flags;
        try testing.expectEqual(c.want, parse(&kwp).params.checksum);
        // DS1, DS2 (element 9) and KWP2000 BMW (element 33) read the flags and never refuse
        // either.
        var ds: [10]u32 = @splat(0);
        ds[0] = 5;
        ds[9] = c.flags;
        try testing.expectEqual(Parsed.upstream_only, parse(&ds));
        var bmw: [34]u32 = @splat(0);
        bmw[0] = 0x010C;
        bmw[33] = c.flags;
        try testing.expectEqual(Parsed.upstream_only, parse(&bmw));
    }
}

test "parse: D-CAN is IFH-0014 here, where the .NET engine accepts it" {
    // Decision J: no D-CAN transport in this engine. The .NET engine accepts a block of 30 or
    // more (concept-cases.json "0x0110, full block") and answers IFH-0041 to a shorter one; here
    // every D-CAN block is IFH-0014.
    var block: [30]u32 = @splat(0);
    block[0] = 0x0110;
    for (1..block.len + 1) |n| try testing.expectEqual(Parsed{ .raise = errors.ifh_0014 }, parse(block[0..n]));
}

test "parse: a parameter above 0x7FFFFFFF is the negative number upstream's cast makes" {
    const p = parse(&.{ 0x010F, 0x80000000, 0xFFFFFFFF, 0xFFFFFFFE, 0x7FFFFFFF, 0x80000001, 0xFFFFFF00 }).params;
    try testing.expectEqual(std.math.minInt(i32), p.baud);
    try testing.expectEqual(-1, p.timeout_std);
    try testing.expectEqual(-2, p.regen_time);
    try testing.expectEqual(std.math.maxInt(i32), p.timeout_tel_end);
    try testing.expectEqual(-0x7FFFFFFF, p.retry_nr78);
    try testing.expectEqual(-256, p.timeout_nr78);
    const k = parse(&.{ 0x010D, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF, 0xFFFFFFFF }).params;
    for ([_]i32{ k.baud, k.timeout_std, k.regen_time, k.timeout_tel_end, k.interbyte_time, k.retry_nr78, k.timeout_nr78 }) |v| try testing.expectEqual(-1, v);
    // KWP2000 BMW compares its two telegram lengths as int: a negative one is not above 11.
    var bmw: [33]u32 = @splat(0);
    bmw[0] = 0x010C;
    bmw[9] = 0xFFFFFFFF;
    bmw[21] = 0x80000000;
    try testing.expectEqual(Parsed.upstream_only, parse(&bmw));
    bmw[9] = 12;
    try testing.expectEqual(Parsed{ .raise = errors.ifh_0041 }, parse(&bmw));
    bmw[9] = 11;
    bmw[21] = 12;
    try testing.expectEqual(Parsed{ .raise = errors.ifh_0041 }, parse(&bmw));
    bmw[21] = 11;
    try testing.expectEqual(Parsed.upstream_only, parse(&bmw));
    // The concept keeps all 32 bits: 0x0001010F is not BMW-FAST.
    try testing.expectEqual(Parsed{ .raise = errors.ifh_0014 }, parse(&.{ 0x0001010F, 115200, 1200, 20, 10, 2, 5000 }));
    try testing.expectEqual(Parsed{ .raise = errors.ifh_0014 }, parse(&.{0xFFFFFFFF}));
}
