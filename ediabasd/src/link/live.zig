//! The live interface: EdInterfaceObd (EdInterfaceObd.cs, `Obd:` below; EdInterfaceBase.cs,
//! `Base:`) as reference/engine/EdiabasLib.Native/KlineInterface.cs binds it to libkline, behind the
//! interpreter's interface table (interp/iface.zig). It is what an SGBD's interface opcodes reach
//! a cable through: every member is upstream's, read member by member for this cable (no
//! simulation, no EDIC, no Bluetooth or WiFi adapter, the binding's functions in use), and every
//! cable call is link/obd.zig's.
//!
//! Its session comes from an `Opener` it is handed; nothing here can open a device (the structure
//! tests in src/root.zig). The openers today are the test helpers' (testing/replay.zig's, and
//! testing/cable_rig.zig's and testing/job_cases.zig's over it); the installed front is given no
//! cable, so it has none. The opener of the device itself is plan 5's task 15.
//!
//! One `Live` is one EdInterfaceObd with its KlineTransport, and it holds exactly one `Obd` for
//! its whole life (ruling P4-R10 c): the latch, the refusal, the first failure, the persistent
//! send buffer, the pending addresses and the last response time are the Obd's, and live as long
//! as the interface. The .NET engine makes one KlineInterface per request
//! (reference/engine/ediabasd-net/NativeEdiabasApi.cs, `Live()`: a LiveCable is made with the request's
//! live EdiabasNet and disposed with it in `DisposeLive`, after ENDE), and every job of the
//! request runs on it; so whoever makes a `Live` makes one per request, keeps it across that
//! request's jobs, and calls `close` at its end (ruling P4-R11 c).
//!
//! Errors (ruling P4-R11 b, P4-F2): an EDIABAS error upstream sets is `Machine.setError`; a .NET
//! exception upstream throws (the 7-value KWP2000* block, Obd:795; the request checksum written at
//! index 0x800, Obd:4122) fails the job with .NET's text (`Machine.failFmt`), which no trap mask
//! catches; a cancel from the cable or from the job's std.Io cancel is `error.Canceled`, never an
//! EDIABAS error, and nothing is stored.
//!
//! Threads. `cancel` is the one member safe to call from another thread; every other member,
//! the table's `transmit_cancel` included, is called from the job's thread (or, between jobs,
//! from the thread that owns the request), one call at a time. The Obd's session pointer is a
//! plain field: `disconnect` (from xhangup, `close`, or a connect whose declaration is refused)
//! sets it to null and hands the session to the opener, which frees it. The reference guards
//! that pointer with `_handleLock` (KlineTransport.cs:142-148, :255, :266-288: Connect,
//! Disconnect, Cancel and TransmitCancel under one lock); here the Obd's `handle_lock` does the
//! same (rulings P4-R23, P5-R26): taking the opener's session, `disconnect` (null and free),
//! `transmit_cancel` and `cancel` hold it, and nothing holds it across a send or a receive, so a
//! cancel never waits for one. The job's thread reads the pointer without it, since only that
//! thread changes it. `cancel` (the engine runner's, service/engine_runner.zig) cancels the open
//! session, so a send or a receive already waiting returns cancelled at once, and a session taken
//! after it is cancelled as it is taken. The link looks at that cancel, and a job's own std.Io
//! cancel, before each cable call, each repeat and each slice of a wait; the session's cancel
//! ends a receive already waiting.

const std = @import("std");
const kline = @import("kline");
const obd = @import("obd.zig");
const params = @import("params.zig");
const iface = @import("../interp/iface.zig");
const machine = @import("../interp/machine.zig");
const clock = @import("../interp/clock.zig");
const props = @import("../interp/props.zig");
const errors = @import("../interp/errors.zig");

const Machine = machine.Machine;
const Error = iface.Error;

/// Where the live interface gets its cable session: link/obd.zig's (task 4 built it there, where
/// the session is held), the same type, so testing/replay.zig's `opener` is this one. Plan 5's
/// opener writes the latch, checks the gate's identity and the cable's other holders, and opens
/// the device; this plan has only testing/replay.zig's.
pub const Opener = obd.Opener;
pub const OpenResult = obd.OpenResult;
/// libkline's reason and refusal record, and KlineTransport.OnRefused's callback, as the link
/// names them (plan 5's engine runner takes them from here).
pub const Reason = obd.Reason;
pub const RefusalInfo = obd.RefusalInfo;
pub const RefusedHook = obd.RefusedHook;
pub const SentFrame = obd.SentFrame;
pub const latches = obd.latches;

/// InterfaceType, Obd:980.
pub const interface_type = "OBD";
/// InterfaceName, Obd:997.
pub const interface_name = "STD:OBD";
/// InterfaceVerName, Base:702: EdInterfaceObd does not override it.
pub const interface_ver_name = "IFH-STD Version 7.6.0";
/// InterfaceVersion, Obd:989 (XVERS in policy/cases/golden/coverage-replay.jsonl).
pub const interface_version = 209;

/// RawData's one answer on this cable (Obd:2251): to F1 07, 05 03 00.
const raw_f1_07 = [_]u8{ 0x05, 0x03, 0x00 };

/// EdInterfaceObd as KlineInterface.cs binds it to libkline. Every member but `cancel` is called
/// from one thread at a time, the job's; `cancel` is safe from another (see "Threads" in the file
/// comment).
pub const Live = struct {
    link: obd.Obd,
    props: *const props.Props,
    /// ConnectedProtected (Obd:1286 reads it while the binding's functions are in use): what the
    /// last connect answered, false after a disconnect. Not the same as a session being open: a
    /// connect while latched fails with the session that latched still open (KlineTransport.cs:242).
    is_connected: bool = false,
    /// CommAnswerLenProtected (Base:680): the first two of the last array of two or more; set to
    /// 0 0 by a connect (Base:162) and by every setter (Obd:415). Nothing this engine ports reads it
    /// (upstream's EDIC TransmitData and TransDs2 do; DS1 and DS2 set it to -1 0 at Obd:691,
    /// which is not mirrored, as there is no DS transport).
    comm_answer_len: [2]i16 = .{ 0, 0 },
    /// ParSupportFrequent as upstream holds it for a block whose concept this engine has no
    /// transport for (DS1, DS2, 0x010C: params.parse's `upstream_only`, each of which sets it,
    /// Obd:708, :771). Neither concept with a transport here supports frequent mode, and the reset
    /// clears it; so this is the only way it is true.
    frequent_without_transport: bool = false,
    /// State's answer (StateProtected, Obd:1092): valid until the next call.
    state_buf: [2]u8 = .{ 0, 0 },

    /// `arena` holds the copy of each parameter block; `props` is the engine's config properties
    /// (RetryComm); `clk` the engine's clock, whose Io is the job's cancel. Nothing is opened
    /// until a connect.
    pub fn init(arena: std.mem.Allocator, opener: Opener, clk: clock.Clock, p: *const props.Props) Live {
        return .{ .link = .init(arena, opener, clk), .props = p };
    }

    /// The interface table over this Live. The Live must not move while the table is in use.
    pub fn interface(self: *Live) iface.Interface {
        return .{ .ctx = self, .vtable = &vtable };
    }

    /// KlineTransport.LastReason: GateRefused once latched, else the first failure since the
    /// Live was made or `clearReason` ran.
    pub fn lastReason(self: *const Live) kline.session.Reason {
        return self.link.lastReason();
    }

    /// KlineTransport.ClearReason, before each job (NativeEdiabasApi.cs:302): the job's reason is
    /// its own from here; the latch and the refusal stay. The first telegram sent is forgotten
    /// too, so `firstSent` is the job's own (ruling P4-F9).
    pub fn clearReason(self: *Live) void {
        self.link.clearReason();
        self.link.clearFirstSent();
    }

    /// KlineTransport.Refusal: what the gate refused first, null until latched; kept after the
    /// session closes.
    pub fn refusal(self: *const Live) ?kline.session.RefusalInfo {
        return self.link.refusal();
    }

    /// The first telegram handed to the binding's send since the Live was made or `clearReason`
    /// ran (reference/harness/gate-screen/Program.cs's Capture.FirstFrame; ruling P4-F9). Valid until then.
    pub fn firstSent(self: *const Live) ?[]const u8 {
        return self.link.firstSent();
    }

    /// KlineTransport.OnRefused: called once, on the thread that met the first refusal, before
    /// that interface call returns, with what the gate refused (null when libkline could not
    /// say). Null: none.
    pub fn onRefused(self: *Live, hook: ?RefusedHook) void {
        self.link.refused_hook = hook;
    }

    /// KlineTransport.Cancel: safe from another thread (ruling P5-R26: under the link's handle
    /// lock, which every step that takes, drops or closes the session holds); a session opened
    /// after it is cancelled as it opens; the next job's transmit_cancel(false) ends it.
    pub fn cancel(self: *Live) void {
        self.link.cancelFromAnyThread();
    }

    /// The frames every session of this Live sent, in order, as libkline logged them (S5); an
    /// open session's are in once it is handed back (`close`). Valid while the Live's arena is.
    pub fn sentFrames(self: *const Live) []const obd.SentFrame {
        return self.link.sentFrames();
    }

    /// Whether every frame sent is in `sentFrames` (false past `obd.max_sent_frames`, or when a
    /// copy found no memory).
    pub fn sentComplete(self: *const Live) bool {
        return !self.link.sent_overflow;
    }

    /// Whether a cable session was opened on this Live.
    pub fn wasLive(self: *const Live) bool {
        return self.link.sessions_opened > 0;
    }

    /// KlineTransport.LastOpenLatency: "1ms", "16ms" or "unsupported" from the last open whose
    /// session has a label (a recording's has none); null before any.
    pub fn latency(self: *const Live) ?[]const u8 {
        return self.link.last_latency;
    }

    /// KlineInterface.Dispose: InterfaceDisconnect, then the transport's Dispose, which closes an
    /// open session. The latch and the refusal can still be read.
    pub fn close(self: *Live) void {
        self.is_connected = false;
        _ = self.link.disconnect();
    }
};

fn live(ctx: *anyopaque) *Live {
    return @ptrCast(@alignCast(ctx));
}

const vtable: iface.VTable = .{
    .interface_type = interfaceType,
    .interface_name = interfaceName,
    .interface_ver_name = interfaceVerName,
    .interface_version = interfaceVersion,
    .connected = connected,
    .connect = connect,
    .disconnect = disconnect,
    .reset = reset,
    .boot = boot,
    .transmit_cancel = transmitCancel,
    .set_comm_parameter = setCommParameter,
    .set_comm_repeats = setCommRepeats,
    .set_comm_answer_len = setCommAnswerLen,
    .transmit_data = transmitData,
    .transmit_frequent = transmitFrequent,
    .receive_frequent = receiveFrequent,
    .stop_frequent = stopFrequent,
    .raw_data = rawData,
    .key_bytes = keyBytes,
    .state = state,
    .battery_voltage = batteryVoltage,
    .ignition_voltage = ignitionVoltage,
    .loop_test = loopTest,
    .get_port = getPort,
    .set_port = setPort,
    .set_program_voltage = setProgramVoltage,
    .switch_si_relais = switchSiRelais,
};

fn interfaceType(_: *anyopaque) []const u8 {
    return interface_type;
}

fn interfaceName(_: *anyopaque) []const u8 {
    return interface_name;
}

fn interfaceVerName(_: *anyopaque) []const u8 {
    return interface_ver_name;
}

fn interfaceVersion(_: *anyopaque) u32 {
    return interface_version;
}

/// Connected, Obd:1286: ConnectedProtected (the binding's functions are in use).
fn connected(ctx: *anyopaque) bool {
    return live(ctx).is_connected;
}

/// InterfaceConnect, Obd:1383. First the base's (Base:159): CommRepeats 0 (ruling P4-R12 d),
/// CommParameterProtected null (the field: no declaration, the Par* state kept, the transport's
/// concept kept), CommAnswerLen 0 0; ResponseCount and the simulation file are not ported (nothing
/// here reads them). Then the binding's connect (KlineTransport.Connect, through
/// InterfaceConnectFunc, Obd:1551): once latched it opens nothing; a session already open is
/// kept; otherwise the opener's session is taken and a concept set before is declared to it
/// again. Its answer is ConnectedProtected; false sets IFH-0018.
fn connect(ctx: *anyopaque, m: *Machine) Error!bool {
    const self = live(ctx);
    self.link.setCommRepeats(0);
    self.link.forgetCommParameter();
    self.comm_answer_len = .{ 0, 0 };
    self.is_connected = self.link.connect();
    if (!self.is_connected) {
        try m.setError(errors.ifh_0018);
        return false;
    }
    return true;
}

/// InterfaceDisconnect, Obd:1607: no comm thread to stop, the base's (Base:170, nothing to unload),
/// ConnectedProtected false, then the binding's disconnect, which closes the session (true).
/// CommRepeats and the parameters are kept (only a connect resets them).
fn disconnect(ctx: *anyopaque, _: *Machine) Error!bool {
    const self = live(ctx);
    self.is_connected = false;
    return self.link.disconnect();
}

/// InterfaceReset, Obd:1652: IFH-0056 when not connected (and, as SetError, the job stops there
/// unless that error is trapped), then CommParameter = null through KlineInterface's setter
/// (`clearParameters`); true.
fn reset(ctx: *anyopaque, m: *Machine) Error!bool {
    const self = live(ctx);
    if (!self.is_connected) try m.setError(errors.ifh_0056);
    clearParameters(self);
    return true;
}

/// InterfaceBoot, Obd:1662: frequent mode is never active here (SendBufferFrequentLength is
/// always 0), so CommParameter = null through KlineInterface's setter; true. No connection check.
fn boot(ctx: *anyopaque, _: *Machine) Error!bool {
    clearParameters(live(ctx));
    return true;
}

/// TransmitCancel, Obd:2258: the binding's (KlineTransport.TransmitCancel: on the open session
/// only); true. Called from the job's thread; it holds the link's handle lock, as the reference
/// holds `_handleLock`, so it is safe beside a `disconnect` or a `cancel` on another thread (see
/// "Threads" in the file comment). A cancel from another thread is `Live.cancel`.
fn transmitCancel(ctx: *anyopaque, cancel: bool) bool {
    return live(ctx).link.transmitCancel(cancel);
}

/// The CommParameter setter as KlineInterface.cs:19 overrides it (Obd:390 under it), with
/// `block` as the job hands it (valid only during the call: the Obd copies it). CommAnswerLen
/// becomes 0 0 (Obd:415). The setter's EDIABAS error is set on the machine; .NET's exception (the
/// 7-value KWP2000* block) fails the job with its text. The block is read only by params.parse
/// and the Obd, which bound every index by its length. A block longer than
/// `obd.max_comm_parameters` is IFH-0041 before upstream's reset, CommAnswerLen's included
/// (ruling P4-R14, README D40): the interface's state stays as it was.
fn setCommParameter(ctx: *anyopaque, m: *Machine, block: []const u32) Error!void {
    const self = live(ctx);
    if (block.len > obd.max_comm_parameters) return m.setError(errors.ifh_0041);
    self.comm_answer_len = .{ 0, 0 };
    self.frequent_without_transport = params.parse(block) == .upstream_only;
    switch (try self.link.setCommParameter(block)) {
        .ok => {},
        .raise => |code| try m.setError(code),
        .failed => |f| return m.failFmt("{s}", .{f.exception}),
    }
}

/// CommParameter = null (InterfaceReset and InterfaceBoot): the empty block declared to an open
/// session (KlineTransport.SetConcept(null)), then the setter's reset: every parameter cleared,
/// CommAnswerLen 0 0 (Obd:415, before the setter's null return).
fn clearParameters(self: *Live) void {
    self.comm_answer_len = .{ 0, 0 };
    self.frequent_without_transport = false;
    self.link.clearCommParameter();
}

/// CommRepeats' setter (Base:672): kept whole.
fn setCommRepeats(ctx: *anyopaque, repeats: u32) void {
    live(ctx).link.setCommRepeats(repeats);
}

/// CommAnswerLen's setter (Base:680): the first two of two or more are kept (its log line is not
/// ported); fewer change nothing. Only `lens[0]` and `lens[1]` are read.
fn setCommAnswerLen(ctx: *anyopaque, _: *Machine, lens: []const i16) Error!void {
    if (lens.len >= 2) live(ctx).comm_answer_len = .{ lens[0], lens[1] };
}

/// TransmitData, Obd:1674: the Obd's transmit with RetryComm (Obd:3653, read from the config
/// properties at each call, as upstream reads it). A response is the answer, an empty one too
/// (CommRepeats 0xFFFFFFFF makes no attempt and answers an empty array: a success, ruling P4-R12
/// d); it lies in the Obd's receive buffer, valid until the next transmit. An EDIABAS error is
/// set and the answer is upstream's false (null). The request is copied into the Obd's send
/// buffer (a request longer than it is IFH-0031, nothing copied).
fn transmitData(ctx: *anyopaque, m: *Machine, request: []const u8) Error!?[]const u8 {
    const self = live(ctx);
    switch (self.link.transmit(request, self.props.retryComm())) {
        .response => |bytes| return bytes,
        .raise => |code| {
            try m.setError(code);
            return null;
        },
        .failed => |text| return m.failFmt("{s}", .{text}),
        .canceled => return error.Canceled,
    }
}

/// TransmitFrequent, Obd:2049: IFH-0006 and false on every path this cable reaches. No
/// parameters (Obd:2052); a concept without frequent support, which BMW-FAST, KWP2000* and the
/// reset are (Obd:2057); an empty request (Obd:2063). For a block whose concept upstream supports
/// it for but this engine has no transport for (DS1, DS2, 0x010C), upstream starts that concept's
/// frequent mode on the latched transport and gets its error; here IFH-0006 with no cable call
/// (ruling P4-R9, a difference for the README).
fn transmitFrequent(_: *anyopaque, m: *Machine, _: []const u8) Error!bool {
    try m.setError(errors.ifh_0006);
    return false;
}

/// ReceiveFrequent, Obd:2116: no parameters is IFH-0006 and false (Obd:2120); a concept without
/// frequent support answers an empty array, true (Obd:2125), with no cable call. For DS1, DS2 and
/// 0x010C upstream receives through that concept's transmit on the latched transport; here
/// IFH-0006 and false with no cable call (ruling P4-R9, a difference for the README).
fn receiveFrequent(ctx: *anyopaque, m: *Machine) Error!?[]const u8 {
    const self = live(ctx);
    if (self.link.commParameter() == null or self.frequent_without_transport) {
        try m.setError(errors.ifh_0006);
        return null;
    }
    return &.{};
}

/// StopFrequent, Obd:2179: not EDIC, so only the comm thread is stopped (there is none); true,
/// no cable call, connected or not.
fn stopFrequent(_: *anyopaque, _: *Machine) Error!bool {
    return true;
}

/// RawData, Obd:2225, not EDIC: F1 07 answers 05 03 00, anything else an empty array; true, no
/// cable call, connected or not (xraw checks the connection). Only a request of exactly two
/// bytes is read.
fn rawData(_: *anyopaque, _: *Machine, request: []const u8) Error!?[]const u8 {
    if (request.len == 2 and request[0] == 0xF1 and request[1] == 0x07) return &raw_f1_07;
    return &.{};
}

/// KeyBytes, Obd:1005: not connected is IFH-0056 and null. Connected: ParHasKeyBytes is false
/// for every block this cable can hold (BMW-FAST, KWP2000*, the reset, and DS1, DS2 and 0x010C,
/// which never set it; the concepts that do, 2 and 3, are refused before, Obd:596, :633), so
/// the answer is the empty array (ByteArray0), with no cable call.
fn keyBytes(ctx: *anyopaque, m: *Machine) Error!?[]const u8 {
    if (!live(ctx).is_connected) {
        try m.setError(errors.ifh_0056);
        return null;
    }
    return &.{};
}

/// State, Obd:1082: not connected is IFH-0056 and null; else 00 and 00 or 30 from the DSR line
/// (Obd.stateBytes), GetDsrState's IFH-0019 set first when the line cannot be read. The bytes
/// are valid until the next call.
fn state(ctx: *anyopaque, m: *Machine) Error!?[]const u8 {
    const self = live(ctx);
    if (!self.is_connected) {
        try m.setError(errors.ifh_0056);
        return null;
    }
    const s = self.link.stateBytes();
    if (s.raise) |code| try m.setError(code);
    self.state_buf = s.bytes;
    return &self.state_buf;
}

/// GetDsrState (Obd:2905) for a voltage: high is `high_value`, low 0; a line that cannot be read
/// sets IFH-0019 and reads as low (0).
fn dsrVoltage(self: *Live, m: *Machine, high_value: i64) Error!?i64 {
    if (!self.is_connected) {
        try m.setError(errors.ifh_0056);
        return null;
    }
    return switch (self.link.dsr()) {
        .state => |on| if (on) high_value else 0,
        .raise => |code| {
            try m.setError(code);
            return 0;
        },
    };
}

/// BatteryVoltage, Obd:1113: not connected is IFH-0056 and no value (Int64.MinValue, null here);
/// else 12000 while the DSR line is high, 0 while it is low (a fixed answer, not a reading).
fn batteryVoltage(ctx: *anyopaque, m: *Machine) Error!?i64 {
    return dsrVoltage(live(ctx), m, obd.battery_voltage_value);
}

/// IgnitionVoltage, Obd:1134: as BatteryVoltage. HasIgnitionStatus is false (KlineTransport.Bind
/// leaves InterfaceHasIgnitionStatusFunc unset, KlineTransport.cs:227), so the answer is always
/// from the DSR line (Obd:1150) and no ignition query is sent, whatever the concept.
fn ignitionVoltage(ctx: *anyopaque, m: *Machine) Error!?i64 {
    return dsrVoltage(live(ctx), m, obd.ignition_voltage_value);
}

/// LoopTest, Obd:1098: not connected is IFH-0056 and 0; else 1. No cable call.
fn loopTest(ctx: *anyopaque, m: *Machine) Error!u32 {
    if (!live(ctx).is_connected) {
        try m.setError(errors.ifh_0056);
        return 0;
    }
    return 1;
}

/// GetPort, Obd:1269: 0 whatever the index (which is not read). No cable call.
fn getPort(_: *anyopaque, _: *Machine, _: u32) Error!i64 {
    return 0;
}

/// SetPort, Obd:1274: nothing. No cable call.
fn setPort(_: *anyopaque, _: *Machine, _: u32, _: u32) Error!void {}

/// SetProgramVoltage, Obd:1278: nothing. No cable call.
fn setProgramVoltage(_: *anyopaque, _: *Machine, _: u32) Error!void {}

/// SwitchSiRelais, Obd:1282: nothing. No cable call.
fn switchSiRelais(_: *anyopaque, _: *Machine, _: u32) Error!void {}

// Tests

const testing = std.testing;
const link_cases = @import("../testing/link_cases.zig");
const replay = @import("../testing/replay.zig");

/// An opener that counts what it is asked, over a recording's (ruling P4-R10 c).
const Counting = struct {
    inner: Opener,
    opens: u32 = 0,
    closes: u32 = 0,

    fn opener(self: *Counting) Opener {
        return .{ .ctx = self, .openFn = openFn, .closeFn = closeFn };
    }

    fn openFn(ctx: *anyopaque) OpenResult {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        self.opens += 1;
        return self.inner.openSession();
    }

    fn closeFn(ctx: *anyopaque, session: *kline.Session) void {
        const self: *Counting = @ptrCast(@alignCast(ctx));
        self.closes += 1;
        self.inner.close(session);
    }
};

/// A test's Live over a counted replay of `events`, on a fixed clock, with a machine whose traps
/// are all off (an EDIABAS error raises: error.Raised, its code in `m.error_last`). Nothing is
/// connected.
const Bench = struct {
    arena: std.heap.ArenaAllocator,
    tmp: testing.TmpDir,
    fixed: clock.Fixed,
    replay: replay.Replay,
    counting: Counting,
    props: props.Props,
    shared: machine.SharedMemory,
    m: Machine,
    live: Live,

    fn init(b: *Bench, events: []const std.json.Value, strict: bool) !void {
        b.arena = .init(testing.allocator);
        errdefer b.arena.deinit();
        b.tmp = testing.tmpDir(.{});
        errdefer b.tmp.cleanup();
        const a = b.arena.allocator();
        const path = try link_cases.writeRecording(a, testing.io, b.tmp.dir, "r.jsonl", events);
        b.fixed = .{ .gpa = a, .local = .{ .year = 2026, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 } };
        b.replay = .init(testing.allocator, testing.io, path, .{ .strict = strict });
        b.counting = .{ .inner = b.replay.opener() };
        b.props = try .init(a, "");
        b.shared = .init(a);
        b.m = try .init(a, &b.shared);
        b.live = .init(a, b.counting.opener(), b.fixed.clock(), &b.props);
    }

    /// `init` with the events as JSON text (an array).
    fn initJson(b: *Bench, json: []const u8, strict: bool) !void {
        var parse_arena = std.heap.ArenaAllocator.init(testing.allocator);
        defer parse_arena.deinit();
        try b.init(try link_cases.parseEvents(parse_arena.allocator(), json), strict);
    }

    fn deinit(b: *Bench) void {
        b.live.close();
        b.replay.deinit();
        b.tmp.cleanup();
        b.arena.deinit();
    }

    fn i(b: *Bench) iface.Interface {
        return b.live.interface();
    }

    /// The strict replay used every event and met no mismatch: no cable call beyond the
    /// recording's.
    fn expectAllUsed(b: *Bench) !void {
        try testing.expectEqual(null, b.replay.mismatch());
        try testing.expectEqual(0, b.replay.remaining());
    }

    /// Every trap off or every trap on: with all on, SetError records the error and the member
    /// goes on to its answer, as under an SGBD's settmr.
    fn trapAll(b: *Bench, on: bool) void {
        b.m.trap_mask = if (on) 0xFFFFFFFF else 0;
    }
};

/// `result` raised `code` (SetError with no trap): the job's EDIABAS error.
fn expectRaised(m: *const Machine, code: errors.Code, result: anytype) !void {
    try testing.expectError(error.Raised, result);
    try testing.expectEqual(code, m.error_last);
}

const fast_block = [_]u32{ 0x010F, 115200, 1200, 20, 10, 2, 5000 };
const fast_setter =
    \\{"op": "concept", "params": [271, 115200, 1200, 20, 10, 2, 5000]},
    \\ {"op": "line", "baud": 115200, "bits": 8, "parity": "none"},
    \\ {"op": "dtr", "on": true}, {"op": "rts", "on": false}, {"op": "interbyte", "ms": 0}
;
/// The ident request with a byte of room for its checksum (as xsend hands it), and its answer.
const ident = [_]u8{ 0x82, 0x12, 0xF1, 0x1A, 0x80, 0x00 };
const ident_answer = [_]u8{ 0x82, 0xF1, 0x12, 0x5A, 0x80, 0x5F };
/// The ident transmit's calls with the BMW-FAST block (the golden "ident answered"'s last six).
const ident_calls =
    \\{"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"},
    \\ {"op": "recv", "hex": "8212F11A801F", "want": 6, "timeout_ms": 120, "tel_end_ms": 30},
    \\ {"op": "recv", "hex": "82F1125A", "want": 4, "timeout_ms": 1220, "tel_end_ms": 30},
    \\ {"op": "recv", "hex": "805F", "want": 2, "timeout_ms": 30, "tel_end_ms": 30}
;

/// A recording that is never opened, for a Live whose opener fails.
const FailingOpen = struct {
    reason: kline.session.Reason,
    asked: u32 = 0,

    fn opener(self: *FailingOpen) Opener {
        return .{ .ctx = self, .openFn = openFn, .closeFn = closeFn };
    }

    fn openFn(ctx: *anyopaque) OpenResult {
        const self: *FailingOpen = @ptrCast(@alignCast(ctx));
        self.asked += 1;
        return .{ .failed = self.reason };
    }

    fn closeFn(_: *anyopaque, _: *kline.Session) void {}
};

test "connect opens through the opener once; a second connect keeps the session; a failed open is IFH-0018" {
    // KlineTransport.Connect (KlineTransport.cs:243): a session already open is kept. The opener
    // is asked once per connect that finds no session: again after a disconnect, never for a
    // second connect, a setter, a transmit or a job's start (ruling P4-R10 c).
    var b: Bench = undefined;
    try b.initJson("[" ++ fast_setter ++ ", " ++ ident_calls ++ "]", true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(!i.connected());
    try testing.expect(try i.connect(&b.m));
    try testing.expect(i.connected());
    try testing.expectEqual(1, b.counting.opens);
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(1, b.counting.opens);
    try i.setCommParameter(&b.m, &fast_block);
    try testing.expectEqualSlices(u8, &ident_answer, (try i.transmitData(&b.m, &ident)).?);
    // A job's start, as the JobHost makes it (and NativeEdiabasApi.cs:302): nothing is opened.
    b.live.clearReason();
    try testing.expect(i.transmitCancel(false));
    try testing.expectEqual(1, b.counting.opens);
    try b.expectAllUsed();
    try testing.expect(try i.disconnect(&b.m));
    try testing.expect(!i.connected());
    try testing.expectEqual(1, b.counting.closes);
    // A reconnect opens again: a new session from the recording's first event, to which the
    // concept kept from the setter is declared again (the next test's subject).
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(2, b.counting.opens);
    try testing.expect(try i.disconnect(&b.m));
    try testing.expectEqual(2, b.counting.closes);
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(errors.err_none, b.m.error_last);

    // An open that fails: IFH-0018 and false, the opener's reason kept; asked again by the next
    // connect, as no session was found.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var fixed: clock.Fixed = .{ .gpa = a, .local = b.fixed.local };
    var p = try props.Props.init(a, "");
    var shared = machine.SharedMemory.init(a);
    var m = try Machine.init(a, &shared);
    var failing: FailingOpen = .{ .reason = .no_device };
    var lv = Live.init(a, failing.opener(), fixed.clock(), &p);
    defer lv.close();
    const f = lv.interface();
    try expectRaised(&m, errors.ifh_0018, f.connect(&m));
    try testing.expect(!f.connected());
    try testing.expectEqual(kline.session.Reason.no_device, lv.lastReason());
    m.trap_mask = 0xFFFFFFFF;
    try testing.expect(!try f.connect(&m));
    try testing.expectEqual(2, failing.asked);
    try testing.expect(!f.connected());
}

test "connect declares a stored concept again, as KlineTransport does" {
    // Base:159 runs first: CommRepeats 0 (P4-R12 d), CommParameterProtected null (the field, not
    // the setter: nothing declared, the Par* state kept) and CommAnswerLen 0 0. KlineTransport's
    // concept is not touched, so a connect that opens a session declares it (KlineTransport.cs:258)
    // and a transmit is IFH-0006 (Obd:1861) with no cable call until the next setter. A
    // disconnect keeps CommRepeats.
    var b: Bench = undefined;
    try b.initJson("[" ++ fast_setter ++ "]", true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    i.setCommRepeats(3);
    try i.setCommParameter(&b.m, &fast_block);
    try i.setCommAnswerLen(&b.m, &.{ 5, 6, 7 });
    try testing.expectEqual([2]i16{ 5, 6 }, b.live.comm_answer_len);
    try i.setCommAnswerLen(&b.m, &.{9});
    try testing.expectEqual([2]i16{ 5, 6 }, b.live.comm_answer_len);
    try b.expectAllUsed();
    try testing.expect(try i.disconnect(&b.m));
    try testing.expectEqual(3, b.live.link.comm_repeats);
    // The new session's first call is the concept, declared again: the recording's first event.
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(4, b.replay.remaining());
    try testing.expectEqual(0, b.live.link.comm_repeats);
    try testing.expectEqual([2]i16{ 0, 0 }, b.live.comm_answer_len);
    try testing.expectEqual(null, b.live.link.commParameter());
    try testing.expectEqual(@as(?params.Concept, .bmw_fast), b.live.link.par().transmit);
    try expectRaised(&b.m, errors.ifh_0006, i.transmitData(&b.m, &ident));
    // A connect with the session open declares nothing.
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(4, b.replay.remaining());
    try testing.expectEqual(2, b.counting.opens);
}

test "reset and boot clear the parameters: a transmit after either is IFH-0006" {
    // Obd:1652 and :1662: CommParameter = null through KlineInterface's setter, so the empty block
    // is declared to the open session (KlineTransport.cs:160) and the reset clears the Par*
    // state and CommAnswerLen. Not connected, reset sets IFH-0056 first; boot does not look.
    var b: Bench = undefined;
    const cleared = ", {\"op\": \"concept\", \"params\": []}";
    try b.initJson("[" ++ fast_setter ++ cleared ++ ", " ++ fast_setter ++ cleared ++ ", " ++ fast_setter ++ cleared ++ "]", true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try i.setCommParameter(&b.m, &fast_block);
    try testing.expect(try i.reset(&b.m));
    try testing.expectEqual(params.cleared, b.live.link.par());
    try expectRaised(&b.m, errors.ifh_0006, i.transmitData(&b.m, &ident));
    try i.setCommParameter(&b.m, &fast_block);
    try i.setCommAnswerLen(&b.m, &.{ 1, 2 });
    try testing.expect(try i.boot(&b.m));
    try testing.expectEqual([2]i16{ 0, 0 }, b.live.comm_answer_len);
    try testing.expectEqual(params.cleared, b.live.link.par());
    try expectRaised(&b.m, errors.ifh_0006, i.transmitData(&b.m, &ident));
    // Not connected with the session still open (as after a latched connect): under a trap the
    // reset goes on past IFH-0056 and still clears (Obd:1658 runs after a trapped SetError).
    try i.setCommParameter(&b.m, &fast_block);
    b.live.is_connected = false;
    b.trapAll(true);
    try testing.expect(try i.reset(&b.m));
    try testing.expectEqual(errors.trapBit(errors.ifh_0056), b.m.trap_bit);
    try testing.expectEqual(params.cleared, b.live.link.par());
    try testing.expectEqual(null, b.live.link.commParameter());
    b.trapAll(false);
    b.m.error_last = errors.err_none;
    b.live.is_connected = true;
    try b.expectAllUsed();
    // Not connected: reset is IFH-0056 (raised, so nothing more is done); under a trap it goes
    // on and answers true. Boot answers true. Neither reaches the closed session.
    try testing.expect(try i.disconnect(&b.m));
    try expectRaised(&b.m, errors.ifh_0056, i.reset(&b.m));
    b.trapAll(true);
    try testing.expect(try i.reset(&b.m));
    b.trapAll(false);
    try testing.expect(try i.boot(&b.m));
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(1, b.counting.opens);
}

/// A case of concept-cases.json by name.
fn conceptCase(cases: []const link_cases.ConceptCase, name: []const u8) !link_cases.ConceptCase {
    for (cases) |c| if (std.mem.eql(u8, c.name, name)) return c;
    return error.TestUnexpectedResult;
}

test "a refused concept latches: the job gets IFH-0041 and the calls are the reference's" {
    // Review Focus 4: concept-cases.json's DS2 block through the table, on a strict replay of the
    // reference's calls, which must be used up exactly (any other call is a mismatch). Then
    // (ruling P4-R9) xsend, xsendf and xrequf in the same job: IFH-0006 with no cable call, the
    // link holding the reset state. Then (rulings P4-F3, P4-R10 c) a disconnect and connects:
    // nothing is opened, IFH-0018, the refusal kept.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const c = try conceptCase(try link_cases.readConceptCases(arena.allocator(), @embedFile("concept_cases")), "0x0006, long enough");
    try testing.expectEqualStrings("EDIABAS_IFH_0041", c.@"error");
    var b: Bench = undefined;
    try b.init(c.strict, true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try expectRaised(&b.m, errors.fromName(c.@"error").?, i.setCommParameter(&b.m, c.params));
    try b.expectAllUsed();
    try testing.expectEqualStrings(c.last_reason, obd.reasonName(b.live.lastReason()));
    try testing.expectEqualStrings(c.refusal.?, @tagName(b.live.refusal().?.reason));
    // P4-R9: no transmit function, and no frequent mode, with no cable call.
    try expectRaised(&b.m, errors.ifh_0006, i.transmitData(&b.m, &ident));
    try expectRaised(&b.m, errors.ifh_0006, i.transmitFrequent(&b.m, &ident));
    try expectRaised(&b.m, errors.ifh_0006, i.receiveFrequent(&b.m));
    try b.expectAllUsed();
    // A later BMW-FAST block (its declaration refused inside libkline, session.zig:484, and its
    // line calls by the binding's latch check: no cable call) has no frequent support:
    // ParSupportFrequent is false again (the reset, Obd:443), so xrequf answers the empty array.
    try expectRaised(&b.m, errors.ifh_0041, i.setCommParameter(&b.m, &fast_block));
    try testing.expectEqualSlices(u8, &.{}, (try i.receiveFrequent(&b.m)).?);
    try expectRaised(&b.m, errors.ifh_0006, i.transmitFrequent(&b.m, &ident));
    try b.expectAllUsed();
    // P4-F3 and P4-R10 c: the latch outlives the session; a connect opens nothing.
    const info = b.live.refusal().?;
    try testing.expect(try i.disconnect(&b.m));
    for (0..2) |_| {
        try expectRaised(&b.m, errors.ifh_0018, i.connect(&b.m));
        try testing.expect(!i.connected());
        try testing.expect(try i.disconnect(&b.m));
    }
    try testing.expectEqual(1, b.counting.opens);
    try testing.expectEqual(1, b.counting.closes);
    try testing.expectEqual(info, b.live.refusal().?);
    // A job's start forgets the first failure, never the latch.
    b.live.clearReason();
    try testing.expectEqual(kline.session.Reason.gate_refused, b.live.lastReason());
}

test "a parameter block of more than 1,024 elements is IFH-0041 with the interface's state unchanged (ruling P4-R14, D40)" {
    // Refused before upstream's reset, CommAnswerLen's included (Obd:415): nothing declared, the
    // stored block, the answer lengths and the transmit kept, and the next valid block works.
    var b: Bench = undefined;
    try b.initJson("[" ++ fast_setter ++ ", " ++ ident_calls ++ "]", true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try i.setCommParameter(&b.m, &fast_block);
    try i.setCommAnswerLen(&b.m, &.{ 5, 6 });
    var big = [_]u32{0} ** (obd.max_comm_parameters + 1);
    // A block upstream would take as BMW-FAST's, and as upstream_only's if parsed as concept 6.
    @memcpy(big[0..fast_block.len], &fast_block);
    try expectRaised(&b.m, errors.ifh_0041, i.setCommParameter(&b.m, &big));
    big[0] = 6;
    try expectRaised(&b.m, errors.ifh_0041, i.setCommParameter(&b.m, &big));
    try testing.expectEqual([2]i16{ 5, 6 }, b.live.comm_answer_len);
    try testing.expect(!b.live.frequent_without_transport);
    try testing.expectEqualSlices(u32, &fast_block, b.live.link.commParameter().?);
    try testing.expect(!b.live.link.isLatched());
    // The transmit the first block set up still runs, on the recording's calls.
    try testing.expectEqualSlices(u8, &ident_answer, (try i.transmitData(&b.m, &ident)).?);
    try b.expectAllUsed();
}

test "D-CAN: IFH-0014, no line call, no latch, and a later BMW-FAST block still works" {
    // Decision J: D-CAN is declared (the gate accepts it), answered IFH-0014, and nothing else
    // is asked of the cable; a BMW-FAST block after it sets the line and transmits.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const c = try conceptCase(try link_cases.readConceptCases(a, @embedFile("concept_cases")), "0x0110, full block");
    var events: std.ArrayList(std.json.Value) = .empty;
    try events.append(a, c.strict[0]);
    try events.appendSlice(a, try link_cases.parseEvents(a, "[" ++ fast_setter ++ ", " ++ ident_calls ++ "]"));
    var b: Bench = undefined;
    try b.init(events.items, true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try expectRaised(&b.m, errors.ifh_0014, i.setCommParameter(&b.m, c.params));
    try testing.expectEqual(null, b.live.refusal());
    try testing.expectEqual(kline.session.Reason.ok, b.live.lastReason());
    try i.setCommParameter(&b.m, &fast_block);
    try testing.expectEqualSlices(u8, &ident_answer, (try i.transmitData(&b.m, &ident)).?);
    try b.expectAllUsed();
}

test "battery and ignition: 12000 with DSR high, 0 with DSR low, IFH-0056 and no value when not connected" {
    // Obd:1113, :1134 (ignition from DSR: the binding leaves HasIgnitionStatus unset), State
    // (Obd:1082), KeyBytes (Obd:1005: the empty array) and LoopTest (Obd:1098): not connected,
    // each sets IFH-0056 and answers no value, with no cable call.
    var b: Bench = undefined;
    try b.initJson(
        \\[{"op": "dsr", "on": true}, {"op": "dsr", "on": true}, {"op": "dsr", "on": false}, {"op": "dsr", "on": false},
        \\ {"op": "dsr", "on": true}, {"op": "dsr", "on": false}]
    , true);
    defer b.deinit();
    const i = b.i();
    try expectRaised(&b.m, errors.ifh_0056, i.batteryVoltage(&b.m));
    try expectRaised(&b.m, errors.ifh_0056, i.ignitionVoltage(&b.m));
    try expectRaised(&b.m, errors.ifh_0056, i.state(&b.m));
    try expectRaised(&b.m, errors.ifh_0056, i.keyBytes(&b.m));
    try expectRaised(&b.m, errors.ifh_0056, i.loopTest(&b.m));
    b.trapAll(true);
    try testing.expectEqual(null, try i.batteryVoltage(&b.m));
    try testing.expectEqual(null, try i.ignitionVoltage(&b.m));
    try testing.expectEqual(null, try i.state(&b.m));
    try testing.expectEqual(null, try i.keyBytes(&b.m));
    try testing.expectEqual(0, try i.loopTest(&b.m));
    b.trapAll(false);
    try testing.expectEqual(0, b.counting.opens);
    b.m.error_last = errors.err_none;
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(12000, try i.batteryVoltage(&b.m));
    try testing.expectEqual(12000, try i.ignitionVoltage(&b.m));
    try testing.expectEqual(0, try i.batteryVoltage(&b.m));
    try testing.expectEqual(0, try i.ignitionVoltage(&b.m));
    try testing.expectEqualSlices(u8, &.{ 0x00, 0x00 }, (try i.state(&b.m)).?);
    try testing.expectEqualSlices(u8, &.{ 0x00, 0x30 }, (try i.state(&b.m)).?);
    try testing.expectEqualSlices(u8, &.{}, (try i.keyBytes(&b.m)).?);
    try testing.expectEqual(1, try i.loopTest(&b.m));
    try b.expectAllUsed();
    try testing.expectEqual(errors.err_none, b.m.error_last);
    // A line that cannot be read (here: a read the recording does not hold) is GetDsrState's
    // IFH-0019; under a trap the voltage reads 0 and the state 00 30.
    try expectRaised(&b.m, errors.ifh_0019, i.batteryVoltage(&b.m));
    b.trapAll(true);
    try testing.expectEqual(0, try i.ignitionVoltage(&b.m));
    try testing.expectEqualSlices(u8, &.{ 0x00, 0x30 }, (try i.state(&b.m)).?);
}

test "the frequent-mode members answer what upstream answers without frequent support" {
    // TransmitFrequent (Obd:2049): IFH-0006 with no parameters, without frequent support (BMW-FAST
    // has none) and for an empty request. ReceiveFrequent (Obd:2116): IFH-0006 with no
    // parameters; without frequent support the empty array, true. StopFrequent (Obd:2179): true.
    // RawData (Obd:2225): F1 07 is 05 03 00, anything else the empty array. The ports (Obd:1269 to
    // :1282): 0 and nothing. None makes a cable call.
    var b: Bench = undefined;
    try b.initJson("[" ++ fast_setter ++ "]", true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try expectRaised(&b.m, errors.ifh_0006, i.transmitFrequent(&b.m, &ident));
    try expectRaised(&b.m, errors.ifh_0006, i.receiveFrequent(&b.m));
    try i.setCommParameter(&b.m, &fast_block);
    b.m.error_last = errors.err_none;
    try expectRaised(&b.m, errors.ifh_0006, i.transmitFrequent(&b.m, &ident));
    try expectRaised(&b.m, errors.ifh_0006, i.transmitFrequent(&b.m, &.{}));
    b.m.error_last = errors.err_none;
    try testing.expectEqualSlices(u8, &.{}, (try i.receiveFrequent(&b.m)).?);
    try testing.expect(try i.stopFrequent(&b.m));
    try testing.expectEqual(errors.err_none, b.m.error_last);
    b.trapAll(true);
    try testing.expect(!try i.transmitFrequent(&b.m, &ident));
    b.trapAll(false);
    try testing.expectEqualSlices(u8, &.{ 0x05, 0x03, 0x00 }, (try i.rawData(&b.m, &.{ 0xF1, 0x07 })).?);
    try testing.expectEqualSlices(u8, &.{}, (try i.rawData(&b.m, &.{ 0xF1, 0x07, 0x00 })).?);
    try testing.expectEqualSlices(u8, &.{}, (try i.rawData(&b.m, &.{0xF1})).?);
    try testing.expectEqualSlices(u8, &.{}, (try i.rawData(&b.m, &.{})).?);
    try testing.expectEqual(0, try i.getPort(&b.m, 0xFFFFFFFF));
    try i.setPort(&b.m, 3, 1);
    try i.setProgramVoltage(&b.m, 5000);
    try i.switchSiRelais(&b.m, 100);
    try b.expectAllUsed();
    // Not connected, StopFrequent and RawData still answer (their opcodes check the connection).
    try testing.expect(try i.disconnect(&b.m));
    try testing.expect(try i.stopFrequent(&b.m));
    try testing.expectEqualSlices(u8, &.{ 0x05, 0x03, 0x00 }, (try i.rawData(&b.m, &.{ 0xF1, 0x07 })).?);
}

test "type OBD, name STD:OBD, version 209, and the version name the base class gives" {
    var b: Bench = undefined;
    try b.initJson("[]", true);
    defer b.deinit();
    const i = b.i();
    try testing.expectEqualStrings("OBD", i.interfaceType());
    try testing.expectEqualStrings("STD:OBD", i.interfaceName());
    try testing.expectEqualStrings("IFH-STD Version 7.6.0", i.interfaceVerName());
    try testing.expectEqual(209, i.interfaceVersion());
    try testing.expectEqual(0, b.counting.opens);
}

test "a cancel from the cable is error.Canceled and sets no EDIABAS error; .NET's exceptions fail the job with their text" {
    // Rulings P4-F2 and P4-R11 b: Transmit.canceled is error.Canceled, Transmit.failed and the
    // setter's exception are a job failure (Machine.fail: no trap catches it); neither is an
    // EDIABAS error a job could trap, and nothing is stored.
    var b: Bench = undefined;
    try b.initJson(
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"}]
    , false);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try i.setCommParameter(&b.m, &fast_block);
    try testing.expect(i.transmitCancel(true));
    try testing.expectError(error.Canceled, i.transmitData(&b.m, &ident));
    try testing.expectEqual(errors.err_none, b.m.error_last);
    try testing.expectEqual(kline.session.Reason.ok, b.live.lastReason());
    try testing.expect(i.transmitCancel(false));
    // A request whose header says 0x800 or more: the checksum at index 0x800 (P4-R11 a).
    try testing.expectError(error.Failed, i.transmitData(&b.m, &.{ 0x80, 0x12, 0xF1, 0x00, 0x07, 0xFA }));
    try testing.expectEqualStrings("Index was outside the bounds of the array.", b.m.failure);
    // The 7-value KWP2000* block (Obd:795): trapped errors make no difference.
    b.trapAll(true);
    b.m.failure = "";
    try testing.expectError(error.Failed, i.setCommParameter(&b.m, &.{ 0x010D, 9600, 1200, 20, 10, 5, 2 }));
    try testing.expectEqualStrings("Index was outside the bounds of the array.", b.m.failure);
    try testing.expectEqual(errors.err_none, b.m.error_last);
}

test "quirk: the 7-value KWP2000* block's state lasts into a later job, where libkline refuses its send (no line set)" {
    // Task 7's question, from upstream and reference/engine/ediabasd-net: between two jobs of a request
    // EdiabasNet calls only TransmitCancel(false) (EdiabasNet.cs:5760) and the .NET engine only
    // ClearReason (NativeEdiabasApi.cs:302); nothing sets CommParameter. The throw at Obd:795
    // left CommParameterProtected set (Obd:400) and ParTransmitFunc TransKwp2000S (Obd:790), with
    // TimeoutNr78 and RetryNr78 at the reset's 0, and made no line call. So a later job's xsend
    // runs TransKwp2000S on that state, as upstream's would, and hands libkline an allowed read
    // under KWP2000*. Upstream's state would send it on whatever line the port had; libkline's
    // gate refuses it instead (what send, reason line_settings: no line was set for 0x010D), so
    // nothing is sent, the transmit is IFH-0003, the link latches and the hook gets the refusal.
    // The strict recording holds the calls that reach the replay: the concept, then each
    // transmit's inter-byte time and purge (KlineTransport.cs:222-223 check no latch); the
    // refused send uses no event.
    var b: Bench = undefined;
    try b.initJson(
        \\[{"op": "concept", "params": [269, 9600, 1200, 20, 10, 5, 2]},
        \\ {"op": "interbyte", "ms": 5}, {"op": "purge"}, {"op": "interbyte", "ms": 5}, {"op": "purge"}]
    , true);
    defer b.deinit();
    var seen: RefusedSeen = .{};
    b.live.onRefused(seen.hook());
    const i = b.i();
    // Job 1: the setter throws; the job fails, and the engine-side state is upstream's.
    try testing.expect(try i.connect(&b.m));
    try testing.expectError(error.Failed, i.setCommParameter(&b.m, &.{ 0x010D, 9600, 1200, 20, 10, 5, 2 }));
    try testing.expect(b.live.link.commParameter() != null);
    try testing.expectEqual(@as(?params.Concept, .kwp2000_star), b.live.link.par().transmit);
    try testing.expectEqual(0, b.live.link.par().retry_nr78);
    try testing.expect(!b.live.link.isLatched());
    // Job 2, as the job host starts it, with no xconnect of its own.
    b.live.clearReason();
    try testing.expect(i.transmitCancel(false));
    const request = [_]u8{ 0xB8, 0x12, 0xF1, 0x02, 0x1A, 0x80, 0x00 };
    const sent = [_]u8{ 0xB8, 0x12, 0xF1, 0x02, 0x1A, 0x80, 0xC3 };
    try expectRaised(&b.m, errors.ifh_0003, i.transmitData(&b.m, &request));
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(2, b.replay.remaining());
    try testing.expect(b.live.link.isLatched());
    try testing.expectEqual(kline.session.Reason.gate_refused, b.live.lastReason());
    const info = b.live.refusal().?;
    try testing.expect(info.what == .send and info.reason == .line_settings and info.concept.? == 0x010D);
    try testing.expectEqualSlices(u8, &sent, info.frame[0..info.frame_len]);
    try testing.expectEqual(1, seen.calls);
    try testing.expectEqual(info, seen.info.?);
    // Nothing more is sent: the same transmit again stops at the link's latch, and job 3's
    // connect opens nothing (IFH-0018).
    b.live.clearReason();
    try expectRaised(&b.m, errors.ifh_0003, i.transmitData(&b.m, &request));
    try b.expectAllUsed();
    try testing.expect(try i.disconnect(&b.m));
    try expectRaised(&b.m, errors.ifh_0018, i.connect(&b.m));
    try testing.expectEqual(1, b.counting.opens);
    try testing.expectEqual(1, seen.calls);
    try testing.expectEqual(0, b.live.sentFrames().len);
}

test "an empty response is a successful transmit, and RetryComm is read from the config at each transmit" {
    // Ruling P4-R12 d: CommRepeats 0xFFFFFFFF makes no attempt (upstream's wrap) and TransmitData
    // answers true with an empty array: not null, no error, nothing sent. RetryComm 0 (Obd:3653)
    // makes one attempt whatever CommRepeats is: here a silent module, so one attempt's calls.
    var b: Bench = undefined;
    try b.initJson("[" ++ fast_setter ++
        \\, {"op": "interbyte", "ms": 0}, {"op": "purge"}, {"op": "send", "hex": "8212F11A801F"},
        \\ {"op": "recv", "hex": "8212F11A801F", "want": 6, "timeout_ms": 120, "tel_end_ms": 30},
        \\ {"op": "recv", "hex": "", "want": 4, "timeout_ms": 1220, "tel_end_ms": 30, "reason": "timeout"}]
    , true);
    defer b.deinit();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try i.setCommParameter(&b.m, &fast_block);
    i.setCommRepeats(0xFFFFFFFF);
    const empty = (try i.transmitData(&b.m, &ident)).?;
    try testing.expectEqual(0, empty.len);
    try testing.expectEqual(errors.err_none, b.m.error_last);
    i.setCommRepeats(1);
    try b.props.set("RetryComm", "0", false);
    try expectRaised(&b.m, errors.ifh_0009, i.transmitData(&b.m, &ident));
    try b.expectAllUsed();
}

test "firstSent: the first telegram handed to the binding's send, a refused one too; clearReason forgets it" {
    // Ruling P4-F9, for the gate screen (task 10): what reference/harness/gate-screen/Program.cs's Capture keeps.
    // The golden "refused write" through the table: the gate refuses the frame, IFH-0003.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var c: ?link_cases.LinkCase = null;
    for (try link_cases.readLinkCases(a, @embedFile("link_cases"))) |lc| {
        if (std.mem.eql(u8, lc.name, "refused write")) c = lc;
    }
    const case = c orelse return error.TestUnexpectedResult;
    const refused = case.strict[case.strict.len - 1].object;
    var frame: [64]u8 = undefined;
    const want = try std.fmt.hexToBytes(&frame, refused.get("hex").?.string);
    // Then the same request again in the next job, on the latched link: the inter-byte time and
    // the purge still reach libkline (KlineTransport.cs:222-223 check no latch), and the binding's
    // send refuses it before libkline (:328). The gate screen sees that frame too.
    var events: std.ArrayList(std.json.Value) = .empty;
    try events.appendSlice(a, case.strict);
    try events.appendSlice(a, try link_cases.parseEvents(a,
        \\[{"op": "interbyte", "ms": 0}, {"op": "purge"}]
    ));
    var b: Bench = undefined;
    try b.init(events.items, true);
    defer b.deinit();
    const i = b.i();
    try testing.expectEqual(null, b.live.firstSent());
    try testing.expect(try i.connect(&b.m));
    try i.setCommParameter(&b.m, case.params);
    const request = try std.mem.concat(a, u8, &.{ case.calls[0].transmit, &.{0} });
    try expectRaised(&b.m, errors.ifh_0003, i.transmitData(&b.m, request));
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(2, b.replay.remaining());
    try testing.expectEqualSlices(u8, want, b.live.firstSent().?);
    try testing.expectEqualSlices(u8, want, b.live.refusal().?.frame[0..b.live.refusal().?.frame_len]);
    b.live.clearReason();
    try testing.expectEqual(null, b.live.firstSent());
    try testing.expectEqual(kline.session.Reason.gate_refused, b.live.lastReason());
    try expectRaised(&b.m, errors.ifh_0003, i.transmitData(&b.m, request));
    try b.expectAllUsed();
    try testing.expectEqualSlices(u8, want, b.live.firstSent().?);
}

test "close hands an opened session back once, and nothing when none was opened" {
    // KlineInterface.Dispose (P4-R11 c): the session goes back to the opener exactly once.
    var b: Bench = undefined;
    try b.initJson("[]", true);
    defer b.deinit();
    b.live.close();
    try testing.expectEqual(0, b.counting.closes);
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(1, b.counting.opens);
    b.live.close();
    try testing.expectEqual(1, b.counting.closes);
    try testing.expect(!i.connected());
    b.live.close();
    try testing.expect(try i.disconnect(&b.m));
    try testing.expectEqual(1, b.counting.closes);
}

// ---- plan 5, task 9: onRefused, cancel, latency ------------------------------------------------

/// What an onRefused hook saw: how many calls, the info of each, and on which thread.
const RefusedSeen = struct {
    calls: u32 = 0,
    reason: ?Reason = null,
    info: ?RefusalInfo = null,
    thread: ?std.Thread.Id = null,

    fn hook(self: *RefusedSeen) RefusedHook {
        return .{ .ctx = self, .f = f };
    }

    fn f(ctx: *anyopaque, reason: Reason, info: ?RefusalInfo) void {
        const self: *RefusedSeen = @ptrCast(@alignCast(ctx));
        self.reason = reason;
        self.calls += 1;
        self.info = info;
        self.thread = std.Thread.getCurrentId();
    }
};

test "onRefused is called once, with the first refusal, before the interface call that met it returns" {
    // KlineTransport.Check (:167-183): the first refusal latches and calls OnRefused once, on the
    // thread that met it, inside the call (so a kill before the job ends still leaves the latch).
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const c = try conceptCase(try link_cases.readConceptCases(arena.allocator(), @embedFile("concept_cases")), "0x0006, long enough");
    var b: Bench = undefined;
    try b.init(c.strict, true);
    defer b.deinit();
    var seen: RefusedSeen = .{};
    b.live.onRefused(seen.hook());
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(0, seen.calls);
    try expectRaised(&b.m, errors.fromName(c.@"error").?, i.setCommParameter(&b.m, c.params));
    // Called inside the setter, on this thread, with the refusal the link keeps.
    try testing.expectEqual(1, seen.calls);
    try testing.expectEqual(std.Thread.getCurrentId(), seen.thread.?);
    try testing.expectEqual(b.live.refusal().?, seen.info.?);
    try testing.expectEqualStrings(c.refusal.?, @tagName(seen.info.?.reason));
    // Every later refusal (the latched setter, the latched connect) calls nothing.
    try expectRaised(&b.m, errors.ifh_0041, i.setCommParameter(&b.m, &fast_block));
    try testing.expect(try i.disconnect(&b.m));
    try expectRaised(&b.m, errors.ifh_0018, i.connect(&b.m));
    try testing.expectEqual(1, seen.calls);
}

test "cancel from another thread ends a receive that is waiting; a session opened after cancel is cancelled as it opens" {
    // KlineTransport.Cancel (:142): kline_cancel on the open handle, under _handleLock. A
    // recording's receive never waits (libkline answers it from the file), so "waiting" is shown
    // by order: the cancel lands from another thread, joined, before the receive; libkline's own
    // tests hold that a device receive in progress returns cancelled (receiveCancellable).
    var b: Bench = undefined;
    // A cancelled transmit sends nothing: the link sees the pending cancel before the send
    // (sweep 2026-12-09 F1), and libkline's send answers cancelled too.
    try b.initJson(
        \\[{"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"},
        \\ {"op": "send", "hex": "8212F11A801F"}, {"op": "recv", "hex": "8212F11A801F"}, {"op": "recv", "hex": "82F1125A805F"}]
    , false);
    defer b.deinit();
    const i = b.i();
    // A cancel with nothing open: the session the next connect takes is cancelled as it is taken.
    const before = try std.Thread.spawn(.{}, Live.cancel, .{&b.live});
    before.join();
    try testing.expect(try i.connect(&b.m));
    try i.setCommParameter(&b.m, &fast_block);
    try testing.expectError(error.Canceled, i.transmitData(&b.m, &ident));
    try testing.expectEqual(errors.err_none, b.m.error_last);
    // The next job's start (the JobHost's transmit_cancel(false)) ends it.
    try testing.expect(i.transmitCancel(false));
    try testing.expectEqualSlices(u8, &ident_answer, (try i.transmitData(&b.m, &ident)).?);
    // A cancel on the open session from another thread: the next receive is cancelled.
    const during = try std.Thread.spawn(.{}, Live.cancel, .{&b.live});
    during.join();
    try testing.expectError(error.Canceled, i.transmitData(&b.m, &ident));
    try testing.expect(i.transmitCancel(false));
    try testing.expectEqualSlices(u8, &ident_answer, (try i.transmitData(&b.m, &ident)).?);
    try testing.expectEqual(kline.session.Reason.ok, b.live.lastReason());
    try testing.expectEqual(null, b.replay.mismatch());
    try testing.expectEqual(0, b.replay.remaining());
}

/// An opener over the Bench's counting one whose close records whether the link's handle lock
/// was held while the session was handed back (and so freed).
const LockedClose = struct {
    inner: Opener,
    link: *obd.Obd = undefined,
    closes: u32 = 0,
    held_at_close: u32 = 0,

    fn opener(self: *LockedClose) Opener {
        return .{ .ctx = self, .openFn = openFn, .closeFn = closeFn };
    }

    fn openFn(ctx: *anyopaque) OpenResult {
        const self: *LockedClose = @ptrCast(@alignCast(ctx));
        return self.inner.openSession();
    }

    fn closeFn(ctx: *anyopaque, session: *kline.Session) void {
        const self: *LockedClose = @ptrCast(@alignCast(ctx));
        self.closes += 1;
        if (!self.link.handle_lock.tryLock()) {
            self.held_at_close += 1;
        } else {
            self.link.handle_lock.unlock(std.Io.Threaded.global_single_threaded.io());
        }
        self.inner.close(session);
    }
};

/// The cancel probe: whether the handle lock was held while a cancel from another thread was
/// about to touch the open session, and whether one was open.
const HeldAtCancel = struct {
    calls: u32 = 0,
    held: u32 = 0,
    with_session: u32 = 0,

    fn probe(self: *HeldAtCancel) obd.Obd.CancelProbe {
        return .{ .ctx = self, .f = f };
    }

    fn f(ctx: *anyopaque, o: *obd.Obd) void {
        const self: *HeldAtCancel = @ptrCast(@alignCast(ctx));
        self.calls += 1;
        if (o.session != null) self.with_session += 1;
        if (!o.handle_lock.tryLock()) {
            self.held += 1;
        } else {
            o.handle_lock.unlock(std.Io.Threaded.global_single_threaded.io());
        }
    }
};

test "a cancel from another thread and a disconnect never meet on the session: both hold the handle lock (P5-R26)" {
    // KlineTransport's _handleLock (:142-148, :255, :266-288): the job thread's disconnect hands
    // the session back to the opener, which frees it; a cancel from another thread loads the
    // session and writes into it. Without one lock around both, the cancel can load the pointer,
    // the disconnect free the session, and the cancel then write into freed memory. Sequenced by
    // hooks, not time: the cancel's probe runs where the cancel holds the session, and the
    // opener's close where the disconnect frees it; each finds the lock held, so neither can run
    // inside the other. (Without the lock both probes find it free: that is how this test fails
    // on the code before the fix; a use-after-free itself shows only by chance, as a crash.)
    var b: Bench = undefined;
    try b.initJson("[]", false);
    defer b.deinit();
    var closing: LockedClose = .{ .inner = b.live.link.opener, .link = &b.live.link };
    b.live.link.opener = closing.opener();
    var probe: HeldAtCancel = .{};
    b.live.link.cancel_probe = probe.probe();
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    const t = try std.Thread.spawn(.{}, Live.cancel, .{&b.live});
    t.join();
    try testing.expect(try i.disconnect(&b.m));
    try testing.expectEqual(1, probe.calls);
    try testing.expectEqual(1, probe.with_session);
    try testing.expectEqual(1, probe.held);
    try testing.expectEqual(1, closing.closes);
    try testing.expectEqual(1, closing.held_at_close);
    // A cancel after the disconnect finds no session to touch.
    const after = try std.Thread.spawn(.{}, Live.cancel, .{&b.live});
    after.join();
    try testing.expectEqual(2, probe.calls);
    try testing.expectEqual(1, probe.with_session);
}

/// An opener over the Bench's that gives each session it opens the next label of `labels` (as a
/// device open does; a recording's session has none).
const Labelled = struct {
    inner: Opener,
    labels: []const []const u8,
    next: usize = 0,

    fn opener(self: *Labelled) Opener {
        return .{ .ctx = self, .openFn = openFn, .closeFn = closeFn };
    }

    fn openFn(ctx: *anyopaque) OpenResult {
        const self: *Labelled = @ptrCast(@alignCast(ctx));
        const r = self.inner.openSession();
        if (r == .session and self.next < self.labels.len) {
            r.session.latency_label = self.labels[self.next];
            self.next += 1;
        }
        return r;
    }

    fn closeFn(ctx: *anyopaque, session: *kline.Session) void {
        const self: *Labelled = @ptrCast(@alignCast(ctx));
        self.inner.close(session);
    }
};

test "latency is the last open's label, and null before any" {
    // KlineTransport.LastOpenLatency: the label of the last open that has one; a recording's
    // session has none ("" from libkline), which changes nothing.
    var b: Bench = undefined;
    try b.initJson("[]", false);
    defer b.deinit();
    var labelled: Labelled = .{ .inner = b.live.link.opener, .labels = &.{ "", "16ms", "1ms" } };
    b.live.link.opener = labelled.opener();
    const i = b.i();
    try testing.expectEqual(null, b.live.latency());
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqual(null, b.live.latency());
    try testing.expect(try i.disconnect(&b.m));
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqualStrings("16ms", b.live.latency().?);
    try testing.expect(try i.disconnect(&b.m));
    // Kept after the close, until the next open that has one.
    try testing.expectEqualStrings("16ms", b.live.latency().?);
    try testing.expect(try i.connect(&b.m));
    try testing.expectEqualStrings("1ms", b.live.latency().?);
    b.live.close();
    try testing.expectEqualStrings("1ms", b.live.latency().?);
}

test "the onRefused info is a copy: what the link keeps may change after the hook returns (P5-F5)" {
    // The hook is handed the refusal by value, its 64-byte frame inline: nothing it is given
    // points into the link.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const c = try conceptCase(try link_cases.readConceptCases(arena.allocator(), @embedFile("concept_cases")), "0x0006, long enough");
    var b: Bench = undefined;
    try b.init(c.strict, true);
    defer b.deinit();
    var seen: RefusedSeen = .{};
    b.live.onRefused(seen.hook());
    const i = b.i();
    try testing.expect(try i.connect(&b.m));
    try expectRaised(&b.m, errors.fromName(c.@"error").?, i.setCommParameter(&b.m, c.params));
    const kept = seen.info.?;
    b.live.link.refusal_info.?.frame = @splat(0xEE);
    b.live.link.refusal_info.?.concept = 0xBEEF;
    try testing.expectEqual(kept, seen.info.?);
    try testing.expectEqual(@as(?u32, 0xBEEF), b.live.refusal().?.concept);
    try testing.expect(kept.concept != 0xBEEF);
}
