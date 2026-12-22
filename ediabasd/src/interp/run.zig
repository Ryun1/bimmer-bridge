//! The run loop: upstream's opcode table (OcList, EdiabasNet.cs:1949) and ExecuteJobPrivate's
//! loop (:5796), ported 1:1. Each step reads one instruction at the program counter (operand.zig's
//! decode, the near-address adjustment included), moves the counter past it, logs the ">" line,
//! runs the opcode and logs the "<" line with the new counter (:5833 to :5842).
//!
//! An opcode is run by one of three: a handler of the core (`.core`, ops_*.zig), the `Host`
//! (everything outside the machine: results, tables, files, the interface, config; host.zig's
//! JobHost dispatches each to the ops file its table entry names), or nobody (`.unimplemented`:
//! upstream's 16 entries with no function, which fail as upstream's "Function not implemented"
//! does).

const std = @import("std");
const machine = @import("machine.zig");
const operand = @import("operand.zig");
const trace = @import("trace.zig");
const errors = @import("errors.zig");
const ops_args = @import("ops_args.zig");
const ops_arith = @import("ops_arith.zig");
const ops_convert = @import("ops_convert.zig");
const ops_core = @import("ops_core.zig");
const ops_string = @import("ops_string.zig");
const Machine = machine.Machine;
const OpError = machine.OpError;
const Instruction = operand.Instruction;

/// An opcode this plan runs: given the machine and the decoded instruction, with m.pc already
/// past it (a jump sets m.pc).
pub const Handler = *const fn (m: *Machine, ins: *const Instruction) OpError!void;
/// Who runs an opcode: a handler of this plan, the Host, or nobody (upstream has no function).
pub const Kind = union(enum) { core: Handler, host, unimplemented };
/// One entry of upstream's OcList: code, mnemonic (Pneumonic), Arg0IsNearAddress, and who runs it.
pub const Opcode = struct { code: u8, mnemonic: []const u8, near: bool, kind: Kind };

/// Upstream's OcList (EdiabasNet.cs:1949), all 184 entries in its order; null above 0xB7.
pub fn opcode(code: u8) ?*const Opcode {
    if (code >= table.len) return null;
    return &table[code];
}

/// Whether the opcode's first operand is a near address (OpCode.Arg0IsNearAddress): an imm32
/// there is relative to the next instruction. For operand.decode.
pub fn isNear(code: u8) bool {
    return if (opcode(code)) |op| op.near else false;
}

/// What a host opcode may end in: an OpError, or Canceled, the job cancelled while the host
/// waited (a cancel re-armed during a wait surfaces at the next cancelation point, which may be
/// a cable read or write: rulings R-cancelcable, R-cancelhost). Canceled is never a cable
/// failure nor an EDIABAS error: the run loop ends the job as `cancelled`. Equal to iface.Error.
pub const HostError = OpError || error{Canceled};

/// Everything outside the machine: host.zig's JobHost (tests use their own).
pub const Host = struct {
    ctx: *anyopaque,
    execFn: *const fn (ctx: *anyopaque, m: *Machine, op: *const Opcode, ins: *const Instruction) HostError!void,
};

pub const Options = struct {
    /// Runs the `.host` opcodes; none: every host opcode is NotPorted.
    host: ?Host = null,
    /// The ">" and "<" lines as ExecuteJobPrivate logs them (at log level Info, :5833), and the
    /// "SetError: NAME" lines (Machine.setError writes them to Machine.trace, which runJob sets
    /// to this for the length of the job). Null: no trace, and nothing is built for one.
    trace: ?*std.Io.Writer = null,
    /// How the ">" and "<" lines read their operands: as upstream, or without a trace on the job.
    trace_reads: trace.Reads = .upstream,
    /// Steps run before the job is stopped as step_limit; null: no limit (upstream has none).
    max_steps: ?u64 = null,
    /// The job's Io: checked for a cancel request before each instruction runs, where upstream
    /// checks AbortJobFunc (:5815), so a cancel re-armed during a wait (clock.System.sleep) ends
    /// the job as `cancelled` at the next instruction (ruling R-clockhost). Null: not checked.
    io: ?std.Io = null,
    /// AbortJobFunc (:5815): when the flag is set before an instruction runs, the job ends as
    /// `cancelled` there, after the decode and before the opcode and its lines. Another thread
    /// may set it while the job runs. Null: not checked.
    cancel: ?*const std.atomic.Value(bool) = null,
};

pub const Outcome = union(enum) {
    /// eoj ended the job.
    done,
    /// An EDIABAS error ended it (RaiseError's exception, "Error occurred: NAME").
    raised: errors.Code,
    /// Any other exception ended it: upstream's message.
    failed: []const u8,
    /// An opcode this engine does not run yet, at `addr`; its ">" line was logged.
    not_ported: struct { opcode: u8, addr: u32 },
    /// Options.max_steps steps ran without the job ending.
    step_limit,
    /// The job was cancelled: Options.io had a cancel request or Options.cancel was set before
    /// an instruction, or the host returned error.Canceled. Nothing is logged for the
    /// instruction it ended at but what was written before the cancel was seen.
    cancelled,
};

/// Runs from m.pc until eoj, an error or a stop (ExecuteJobPrivate's loop, :5796). The caller has
/// called m.beginJob. Each step: the instruction at m.pc is decoded (an opcode byte past the
/// table fails before its operands are read, as upstream's), m.pc moves past it, an opcode with
/// no upstream function fails ("Function not implemented") before any line is logged, then the
/// ">" line, the opcode, and the "<" line with the new m.pc. An opcode that raises or fails
/// leaves no "<" line; building a line can itself raise (trace.logStep, with `.upstream` reads).
pub fn runJob(m: *Machine, options: Options) error{ OutOfMemory, WriteFailed }!Outcome {
    const saved = m.trace;
    m.trace = options.trace;
    defer m.trace = saved;
    var steps: u64 = 0;
    while (!m.job_end) {
        if (options.max_steps) |max| {
            if (steps >= max) return .step_limit;
        }
        steps += 1;
        const addr = m.pc;
        var code: u8 = 0;
        step(m, options, &code) catch |e| return switch (e) {
            error.Raised => .{ .raised = m.raised },
            error.Failed => .{ .failed = m.failure },
            error.NotPorted => .{ .not_ported = .{ .opcode = code, .addr = addr } },
            error.Canceled => .cancelled,
            error.OutOfMemory => error.OutOfMemory,
            error.WriteFailed => error.WriteFailed,
        };
    }
    return .done;
}

/// One pass of the loop (:5798 to :5848). `code` is the opcode, once it is known.
fn step(m: *Machine, options: Options, code: *u8) HostError!void {
    const addr = m.pc;
    const ins = try operand.decode(m, isNear);
    code.* = ins.opcode;
    // decode failed on anything past the table, with this message.
    const op = opcode(ins.opcode) orelse return m.fail("executeJob: Opcode out of range");
    m.pc = ins.next;
    // AbortJobFunc's place (:5815): after the decode, before the opcode and its lines.
    if (options.io) |io| try io.checkCancel();
    if (options.cancel) |flag| {
        if (flag.load(.acquire)) return error.Canceled;
    }
    const not_implemented = "executeJob: Function not implemented";
    if (op.kind == .unimplemented) return m.fail(not_implemented);
    try trace.logStep(m, options.trace_reads, '>', addr, op.mnemonic, &ins.a0, &ins.a1);
    switch (op.kind) {
        .core => |h| try h(m, &ins),
        .host => {
            const h = options.host orelse return error.NotPorted;
            try h.execFn(h.ctx, m, op, &ins);
        },
        .unimplemented => return m.fail(not_implemented),
    }
    try trace.logStep(m, options.trace_reads, '<', m.pc, op.mnemonic, &ins.a0, &ins.a1);
}

/// OcList. Every `.host` entry names the ops file host.zig's JobHost runs it with (the test
/// "every host entry names the ops file that runs it" holds the comment to that file's list).
const table = [_]Opcode{
    .{ .code = 0x00, .mnemonic = "move", .near = false, .kind = .{ .core = ops_core.move } },
    .{ .code = 0x01, .mnemonic = "clear", .near = false, .kind = .{ .core = ops_core.clear } },
    .{ .code = 0x02, .mnemonic = "comp", .near = false, .kind = .{ .core = ops_arith.comp } },
    .{ .code = 0x03, .mnemonic = "subb", .near = false, .kind = .{ .core = ops_arith.subb } },
    .{ .code = 0x04, .mnemonic = "adds", .near = false, .kind = .{ .core = ops_arith.adds } },
    .{ .code = 0x05, .mnemonic = "mult", .near = false, .kind = .{ .core = ops_arith.mult } },
    .{ .code = 0x06, .mnemonic = "divs", .near = false, .kind = .{ .core = ops_arith.divs } },
    .{ .code = 0x07, .mnemonic = "and", .near = false, .kind = .{ .core = ops_arith.@"and" } },
    .{ .code = 0x08, .mnemonic = "or", .near = false, .kind = .{ .core = ops_arith.@"or" } },
    .{ .code = 0x09, .mnemonic = "xor", .near = false, .kind = .{ .core = ops_arith.xor } },
    .{ .code = 0x0A, .mnemonic = "not", .near = false, .kind = .{ .core = ops_arith.not } },
    .{ .code = 0x0B, .mnemonic = "jump", .near = true, .kind = .{ .core = ops_core.jump } },
    .{ .code = 0x0C, .mnemonic = "jtsr", .near = true, .kind = .unimplemented },
    .{ .code = 0x0D, .mnemonic = "ret", .near = false, .kind = .unimplemented },
    .{ .code = 0x0E, .mnemonic = "jc", .near = true, .kind = .{ .core = ops_core.jc } },
    .{ .code = 0x0F, .mnemonic = "jae", .near = true, .kind = .{ .core = ops_core.jae } },
    .{ .code = 0x10, .mnemonic = "jz", .near = true, .kind = .{ .core = ops_core.jz } },
    .{ .code = 0x11, .mnemonic = "jnz", .near = true, .kind = .{ .core = ops_core.jnz } },
    .{ .code = 0x12, .mnemonic = "jv", .near = true, .kind = .{ .core = ops_core.jv } },
    .{ .code = 0x13, .mnemonic = "jnv", .near = true, .kind = .{ .core = ops_core.jnv } },
    .{ .code = 0x14, .mnemonic = "jmi", .near = true, .kind = .{ .core = ops_core.jmi } },
    .{ .code = 0x15, .mnemonic = "jpl", .near = true, .kind = .{ .core = ops_core.jpl } },
    .{ .code = 0x16, .mnemonic = "clrc", .near = false, .kind = .{ .core = ops_core.clrc } },
    .{ .code = 0x17, .mnemonic = "setc", .near = false, .kind = .{ .core = ops_core.setc } },
    .{ .code = 0x18, .mnemonic = "asr", .near = false, .kind = .{ .core = ops_arith.asr } },
    .{ .code = 0x19, .mnemonic = "lsl", .near = false, .kind = .{ .core = ops_arith.lsl } },
    .{ .code = 0x1A, .mnemonic = "lsr", .near = false, .kind = .{ .core = ops_arith.lsr } },
    .{ .code = 0x1B, .mnemonic = "asl", .near = false, .kind = .{ .core = ops_arith.asl } },
    .{ .code = 0x1C, .mnemonic = "nop", .near = false, .kind = .{ .core = ops_core.nop } },
    .{ .code = 0x1D, .mnemonic = "eoj", .near = false, .kind = .{ .core = ops_core.eoj } },
    .{ .code = 0x1E, .mnemonic = "push", .near = false, .kind = .{ .core = ops_core.push } },
    .{ .code = 0x1F, .mnemonic = "pop", .near = false, .kind = .{ .core = ops_core.pop } },
    .{ .code = 0x20, .mnemonic = "scmp", .near = false, .kind = .{ .core = ops_string.scmp } },
    .{ .code = 0x21, .mnemonic = "scat", .near = false, .kind = .{ .core = ops_string.scat } },
    .{ .code = 0x22, .mnemonic = "scut", .near = false, .kind = .{ .core = ops_string.scut } },
    .{ .code = 0x23, .mnemonic = "slen", .near = false, .kind = .{ .core = ops_string.slen } },
    .{ .code = 0x24, .mnemonic = "spaste", .near = false, .kind = .{ .core = ops_string.spaste } },
    .{ .code = 0x25, .mnemonic = "serase", .near = false, .kind = .{ .core = ops_string.serase } },
    .{ .code = 0x26, .mnemonic = "xconnect", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x27, .mnemonic = "xhangup", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x28, .mnemonic = "xsetpar", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x29, .mnemonic = "xawlen", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x2A, .mnemonic = "xsend", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x2B, .mnemonic = "xsendf", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x2C, .mnemonic = "xrequf", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x2D, .mnemonic = "xstopf", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x2E, .mnemonic = "xkeyb", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x2F, .mnemonic = "xstate", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x30, .mnemonic = "xboot", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x31, .mnemonic = "xreset", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x32, .mnemonic = "xtype", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x33, .mnemonic = "xvers", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x34, .mnemonic = "ergb", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x35, .mnemonic = "ergw", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x36, .mnemonic = "ergd", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x37, .mnemonic = "ergi", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x38, .mnemonic = "ergr", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x39, .mnemonic = "ergs", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x3A, .mnemonic = "a2flt", .near = false, .kind = .{ .core = ops_convert.a2flt } },
    .{ .code = 0x3B, .mnemonic = "fadd", .near = false, .kind = .{ .core = ops_convert.fadd } },
    .{ .code = 0x3C, .mnemonic = "fsub", .near = false, .kind = .{ .core = ops_convert.fsub } },
    .{ .code = 0x3D, .mnemonic = "fmul", .near = false, .kind = .{ .core = ops_convert.fmul } },
    .{ .code = 0x3E, .mnemonic = "fdiv", .near = false, .kind = .{ .core = ops_convert.fdiv } },
    .{ .code = 0x3F, .mnemonic = "ergy", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x40, .mnemonic = "enewset", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x41, .mnemonic = "etag", .near = true, .kind = .host }, // ops_results
    .{ .code = 0x42, .mnemonic = "xreps", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x43, .mnemonic = "gettmr", .near = false, .kind = .{ .core = ops_core.gettmr } },
    .{ .code = 0x44, .mnemonic = "settmr", .near = false, .kind = .{ .core = ops_core.settmr } },
    .{ .code = 0x45, .mnemonic = "sett", .near = false, .kind = .{ .core = ops_core.sett } },
    .{ .code = 0x46, .mnemonic = "clrt", .near = false, .kind = .{ .core = ops_core.clrt } },
    .{ .code = 0x47, .mnemonic = "jt", .near = true, .kind = .{ .core = ops_core.jt } },
    .{ .code = 0x48, .mnemonic = "jnt", .near = true, .kind = .{ .core = ops_core.jnt } },
    .{ .code = 0x49, .mnemonic = "addc", .near = false, .kind = .{ .core = ops_arith.addc } },
    .{ .code = 0x4A, .mnemonic = "subc", .near = false, .kind = .{ .core = ops_arith.subc } },
    .{ .code = 0x4B, .mnemonic = "break", .near = false, .kind = .{ .core = ops_core.@"break" } },
    .{ .code = 0x4C, .mnemonic = "clrv", .near = false, .kind = .{ .core = ops_core.clrv } },
    .{ .code = 0x4D, .mnemonic = "eerr", .near = false, .kind = .{ .core = ops_core.eerr } },
    .{ .code = 0x4E, .mnemonic = "popf", .near = false, .kind = .{ .core = ops_core.popf } },
    .{ .code = 0x4F, .mnemonic = "pushf", .near = false, .kind = .{ .core = ops_core.pushf } },
    .{ .code = 0x50, .mnemonic = "atsp", .near = false, .kind = .{ .core = ops_core.atsp } },
    .{ .code = 0x51, .mnemonic = "swap", .near = false, .kind = .{ .core = ops_core.swap } },
    .{ .code = 0x52, .mnemonic = "setspc", .near = false, .kind = .{ .core = ops_string.setspc } },
    .{ .code = 0x53, .mnemonic = "srevrs", .near = false, .kind = .{ .core = ops_string.srevrs } },
    .{ .code = 0x54, .mnemonic = "stoken", .near = false, .kind = .{ .core = ops_string.stoken } },
    .{ .code = 0x55, .mnemonic = "parb", .near = false, .kind = .{ .core = ops_args.parl } },
    .{ .code = 0x56, .mnemonic = "parw", .near = false, .kind = .{ .core = ops_args.parl } },
    .{ .code = 0x57, .mnemonic = "parl", .near = false, .kind = .{ .core = ops_args.parl } },
    .{ .code = 0x58, .mnemonic = "pars", .near = false, .kind = .{ .core = ops_args.pars } },
    .{ .code = 0x59, .mnemonic = "fclose", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x5A, .mnemonic = "jg", .near = true, .kind = .{ .core = ops_core.jg } },
    .{ .code = 0x5B, .mnemonic = "jge", .near = true, .kind = .{ .core = ops_core.jge } },
    .{ .code = 0x5C, .mnemonic = "jl", .near = true, .kind = .{ .core = ops_core.jl } },
    .{ .code = 0x5D, .mnemonic = "jle", .near = true, .kind = .{ .core = ops_core.jle } },
    .{ .code = 0x5E, .mnemonic = "ja", .near = true, .kind = .{ .core = ops_core.ja } },
    .{ .code = 0x5F, .mnemonic = "jbe", .near = true, .kind = .{ .core = ops_core.jbe } },
    .{ .code = 0x60, .mnemonic = "fopen", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x61, .mnemonic = "fread", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x62, .mnemonic = "freadln", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x63, .mnemonic = "fseek", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x64, .mnemonic = "fseekln", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x65, .mnemonic = "ftell", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x66, .mnemonic = "ftellln", .near = false, .kind = .host }, // ops_files
    .{ .code = 0x67, .mnemonic = "a2fix", .near = false, .kind = .{ .core = ops_convert.a2fix } },
    .{ .code = 0x68, .mnemonic = "fix2flt", .near = false, .kind = .{ .core = ops_convert.fix2flt } },
    .{ .code = 0x69, .mnemonic = "parr", .near = false, .kind = .{ .core = ops_args.parr } },
    .{ .code = 0x6A, .mnemonic = "test", .near = false, .kind = .{ .core = ops_arith.@"test" } },
    .{ .code = 0x6B, .mnemonic = "wait", .near = false, .kind = .host }, // ops_env
    .{ .code = 0x6C, .mnemonic = "date", .near = false, .kind = .host }, // ops_env
    .{ .code = 0x6D, .mnemonic = "time", .near = false, .kind = .host }, // ops_env
    .{ .code = 0x6E, .mnemonic = "xbatt", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x6F, .mnemonic = "tosp", .near = false, .kind = .unimplemented },
    .{ .code = 0x70, .mnemonic = "xdownl", .near = false, .kind = .unimplemented },
    .{ .code = 0x71, .mnemonic = "xgetport", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x72, .mnemonic = "xignit", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x73, .mnemonic = "xloopt", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x74, .mnemonic = "xprog", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x75, .mnemonic = "xraw", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x76, .mnemonic = "xsetport", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x77, .mnemonic = "xsireset", .near = false, .kind = .host }, // ops_iface
    .{ .code = 0x78, .mnemonic = "xstoptr", .near = false, .kind = .unimplemented },
    .{ .code = 0x79, .mnemonic = "fix2hex", .near = false, .kind = .{ .core = ops_convert.fix2hex } },
    .{ .code = 0x7A, .mnemonic = "fix2dez", .near = false, .kind = .{ .core = ops_convert.fix2dez } },
    .{ .code = 0x7B, .mnemonic = "tabset", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0x7C, .mnemonic = "tabseek", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0x7D, .mnemonic = "tabget", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0x7E, .mnemonic = "strcat", .near = false, .kind = .{ .core = ops_string.strcat } },
    .{ .code = 0x7F, .mnemonic = "pary", .near = false, .kind = .{ .core = ops_args.pary } },
    .{ .code = 0x80, .mnemonic = "parn", .near = false, .kind = .{ .core = ops_args.parn } },
    .{ .code = 0x81, .mnemonic = "ergc", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x82, .mnemonic = "ergl", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x83, .mnemonic = "tabline", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0x84, .mnemonic = "xsendr", .near = false, .kind = .unimplemented },
    .{ .code = 0x85, .mnemonic = "xrecv", .near = false, .kind = .unimplemented },
    .{ .code = 0x86, .mnemonic = "xinfo", .near = false, .kind = .unimplemented },
    .{ .code = 0x87, .mnemonic = "flt2a", .near = false, .kind = .{ .core = ops_convert.flt2a } },
    .{ .code = 0x88, .mnemonic = "setflt", .near = false, .kind = .{ .core = ops_convert.setflt } },
    .{ .code = 0x89, .mnemonic = "cfgig", .near = false, .kind = .host }, // ops_env
    .{ .code = 0x8A, .mnemonic = "cfgsg", .near = false, .kind = .host }, // ops_env
    .{ .code = 0x8B, .mnemonic = "cfgis", .near = false, .kind = .host }, // ops_env
    .{ .code = 0x8C, .mnemonic = "a2y", .near = false, .kind = .{ .core = ops_convert.a2y } },
    .{ .code = 0x8D, .mnemonic = "xparraw", .near = false, .kind = .unimplemented },
    .{ .code = 0x8E, .mnemonic = "hex2y", .near = false, .kind = .{ .core = ops_convert.hex2y } },
    .{ .code = 0x8F, .mnemonic = "strcmp", .near = false, .kind = .{ .core = ops_string.strcmp } },
    .{ .code = 0x90, .mnemonic = "strlen", .near = false, .kind = .{ .core = ops_string.strlen } },
    .{ .code = 0x91, .mnemonic = "y2bcd", .near = false, .kind = .{ .core = ops_convert.y2bcd } },
    .{ .code = 0x92, .mnemonic = "y2hex", .near = false, .kind = .{ .core = ops_convert.y2hex } },
    .{ .code = 0x93, .mnemonic = "shmset", .near = false, .kind = .{ .core = ops_args.shmset } },
    .{ .code = 0x94, .mnemonic = "shmget", .near = false, .kind = .{ .core = ops_args.shmget } },
    .{ .code = 0x95, .mnemonic = "ergsysi", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x96, .mnemonic = "flt2fix", .near = false, .kind = .{ .core = ops_convert.flt2fix } },
    .{ .code = 0x97, .mnemonic = "iupdate", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x98, .mnemonic = "irange", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x99, .mnemonic = "iincpos", .near = false, .kind = .host }, // ops_results
    .{ .code = 0x9A, .mnemonic = "tabseeku", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0x9B, .mnemonic = "flt2y4", .near = false, .kind = .{ .core = ops_convert.flt2y4 } },
    .{ .code = 0x9C, .mnemonic = "flt2y8", .near = false, .kind = .{ .core = ops_convert.flt2y8 } },
    .{ .code = 0x9D, .mnemonic = "y42flt", .near = false, .kind = .{ .core = ops_convert.y42flt } },
    .{ .code = 0x9E, .mnemonic = "y82flt", .near = false, .kind = .{ .core = ops_convert.y82flt } },
    .{ .code = 0x9F, .mnemonic = "plink", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA0, .mnemonic = "pcall", .near = false, .kind = .unimplemented },
    .{ .code = 0xA1, .mnemonic = "fcomp", .near = false, .kind = .{ .core = ops_convert.fcomp } },
    .{ .code = 0xA2, .mnemonic = "plinkv", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA3, .mnemonic = "ppush", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA4, .mnemonic = "ppop", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA5, .mnemonic = "ppushflt", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA6, .mnemonic = "ppopflt", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA7, .mnemonic = "ppushy", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA8, .mnemonic = "ppopy", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xA9, .mnemonic = "pjtsr", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xAA, .mnemonic = "tabsetex", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0xAB, .mnemonic = "ufix2dez", .near = false, .kind = .{ .core = ops_convert.ufix2dez } },
    .{ .code = 0xAC, .mnemonic = "generr", .near = false, .kind = .{ .core = ops_core.generr } },
    .{ .code = 0xAD, .mnemonic = "ticks", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xAE, .mnemonic = "waitex", .near = false, .kind = .host }, // ops_env
    .{ .code = 0xAF, .mnemonic = "xopen", .near = false, .kind = .unimplemented },
    .{ .code = 0xB0, .mnemonic = "xclose", .near = false, .kind = .unimplemented },
    .{ .code = 0xB1, .mnemonic = "xcloseex", .near = false, .kind = .unimplemented },
    .{ .code = 0xB2, .mnemonic = "xswitch", .near = false, .kind = .unimplemented },
    .{ .code = 0xB3, .mnemonic = "xsendex", .near = false, .kind = .unimplemented },
    .{ .code = 0xB4, .mnemonic = "xrecvex", .near = false, .kind = .unimplemented },
    .{ .code = 0xB5, .mnemonic = "ssize", .near = false, .kind = .{ .core = ops_string.ssize } },
    .{ .code = 0xB6, .mnemonic = "tabcols", .near = false, .kind = .host }, // ops_tables
    .{ .code = 0xB7, .mnemonic = "tabrows", .near = false, .kind = .host }, // ops_tables
};

comptime {
    std.debug.assert(table.len == operand.opcode_count);
    for (table, 0..) |op, i| std.debug.assert(op.code == i);
}

const testing = std.testing;
const container = @import("container.zig");
const best_asm = @import("../testing/best_asm.zig");
const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const reg = best_asm.reg;

/// A machine running one job "J" of an SGBD SgbdBuilder writes (its code at 0xA0), opened as
/// container.open opens one, with its trace written to `out`.
const Rig = struct {
    arena: std.heap.ArenaAllocator,
    shared: machine.SharedMemory,
    m: Machine,
    program: container.Program,
    out: std.Io.Writer.Allocating,

    const OneFile = struct {
        data: []const u8,

        fn load(ctx: *anyopaque, arena: std.mem.Allocator, name: []const u8) container.Error![]const u8 {
            const self: *OneFile = @ptrCast(@alignCast(ctx));
            if (!std.mem.eql(u8, name, "t.prg")) return error.FileNotFound;
            return arena.dupe(u8, self.data);
        }
    };

    fn create(code: []const u8) !*Rig {
        const t = try testing.allocator.create(Rig);
        errdefer testing.allocator.destroy(t);
        t.arena = .init(testing.allocator);
        errdefer t.arena.deinit();
        const a = t.arena.allocator();
        t.shared = .init(a);
        var b: SgbdBuilder = .init(a);
        var file: OneFile = .{ .data = b.job("J", "", code).build() };
        var diag: container.Diagnostic = .{};
        t.program = try container.open(a, .{ .ctx = &file, .loadFn = OneFile.load }, "t", &diag);
        t.m = try .init(a, &t.shared);
        t.out = .init(a);
        const job = t.program.job("J").?;
        try testing.expectEqual(0xA0, job.offset);
        try t.m.beginJob(&t.program.units[job.unit], job, .own, "");
        return t;
    }

    fn destroy(t: *Rig) void {
        t.arena.deinit();
        testing.allocator.destroy(t);
    }

    fn run(t: *Rig, options: Options) !Outcome {
        var o = options;
        o.trace = &t.out.writer;
        return runJob(&t.m, o);
    }
};

fn assemble(a: std.mem.Allocator) best_asm.Asm {
    return .init(a);
}

/// policy/cases/golden/opcodes.json, read strictly (a string where a string is meant).
const Text = struct {
    s: []const u8,
    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Text {
        if (try source.peekNextTokenType() != .string) return error.UnexpectedToken;
        return .{ .s = try std.json.innerParse([]const u8, arena, source, options) };
    }
};

test "the opcode table is upstream's: 184 entries, each code, mnemonic and implemented flag as policy/cases/golden/opcodes.json" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const Entry = struct { code: Text, mnemonic: Text, implemented: bool };
    const golden = try std.json.parseFromSliceLeaky([]const Entry, arena.allocator(), @embedFile("opcodes_json"), .{});
    try testing.expectEqual(184, golden.len);
    try testing.expectEqual(operand.opcode_count, golden.len);
    var unimplemented: usize = 0;
    for (golden, 0..) |g, i| {
        const op = opcode(@intCast(i)).?;
        try testing.expectEqual(try std.fmt.parseInt(u8, g.code.s, 16), op.code);
        try testing.expectEqual(@as(u8, @intCast(i)), op.code);
        try testing.expectEqualStrings(g.mnemonic.s, op.mnemonic);
        try testing.expectEqual(g.implemented, op.kind != .unimplemented);
        if (op.kind == .unimplemented) unimplemented += 1;
    }
    try testing.expectEqual(16, unimplemented);
    for (0xB8..0x100) |c| try testing.expectEqual(null, opcode(@intCast(c)));
}

test "the near flag is set for exactly the opcodes upstream marks" {
    // OcList's fourth argument (EdiabasNet.cs:1961 to :2032).
    const near = [_][]const u8{ "jump", "jtsr", "jc", "jae", "jz", "jnz", "jv", "jnv", "jmi", "jpl", "etag", "jt", "jnt", "jg", "jge", "jl", "jle", "ja", "jbe" };
    var count: usize = 0;
    for (0..operand.opcode_count) |c| {
        const op = opcode(@intCast(c)).?;
        const listed = for (near) |n| {
            if (std.mem.eql(u8, n, op.mnemonic)) break true;
        } else false;
        try testing.expectEqual(listed, op.near);
        try testing.expectEqual(listed, isNear(op.code));
        if (op.near) count += 1;
    }
    try testing.expectEqual(near.len, count);
    try testing.expect(!isNear(0xB8));
}

test "97 opcodes are core after this task, and no host entry is left to a task of this plan" {
    // The Core group (task 8), the arguments and shared memory (task 9), the strings (task 10),
    // the arithmetic, logic and shifts (task 11) and the conversions and floats (task 12).
    const core = [_][]const u8{
        "move",     "clear",  "swap",    "nop",     "eoj",
        "jump",     "jc",     "jae",     "jz",      "jnz",
        "jv",       "jnv",    "jmi",     "jpl",     "jt",
        "jnt",      "jg",     "jge",     "jl",      "jle",
        "ja",       "jbe",    "clrc",    "setc",    "clrv",
        "push",     "pop",    "pushf",   "popf",    "atsp",
        "gettmr",   "settmr", "sett",    "clrt",    "eerr",
        "generr",   "break",  "parb",    "parw",    "parl",
        "pars",     "parr",   "pary",    "parn",    "shmset",
        "shmget",   "scmp",   "scat",    "scut",    "slen",
        "spaste",   "serase", "srevrs",  "stoken",  "strcat",
        "strcmp",   "strlen", "setspc",  "ssize",   "comp",
        "subb",     "adds",   "mult",    "divs",    "addc",
        "subc",     "test",   "and",     "or",      "xor",
        "not",      "asr",    "lsl",     "lsr",     "asl",
        "a2flt",    "a2fix",  "fix2flt", "fix2hex", "fix2dez",
        "ufix2dez", "flt2a",  "setflt",  "a2y",     "hex2y",
        "y2bcd",    "y2hex",  "flt2fix", "flt2y4",  "flt2y8",
        "y42flt",   "y82flt", "fadd",    "fsub",    "fmul",
        "fdiv",     "fcomp",
    };
    var count: usize = 0;
    for (0..operand.opcode_count) |c| {
        const op = opcode(@intCast(c)).?;
        const listed = for (core) |n| {
            if (std.mem.eql(u8, n, op.mnemonic)) break true;
        } else false;
        try testing.expectEqual(listed, op.kind == .core);
        if (op.kind == .core) count += 1;
    }
    try testing.expectEqual(97, core.len);
    try testing.expectEqual(97, count);
    // No .host entry is left to a task: each names its ops file (the next test).
    try testing.expect(std.mem.indexOf(u8, @embedFile("run.zig"), "// " ++ "task ") == null);
    try testing.expect(std.mem.indexOf(u8, @embedFile("run.zig"), "// " ++ "plan 3") == null);
}

test "every host entry names the ops file that runs it, and that file lists its mnemonic" {
    const files = .{
        .{ "ops_results", @import("ops_results.zig").mnemonics },
        .{ "ops_tables", @import("ops_tables.zig").mnemonics },
        .{ "ops_env", @import("ops_env.zig").mnemonics },
        .{ "ops_files", @import("ops_files.zig").mnemonics },
        .{ "ops_iface", @import("ops_iface.zig").mnemonics },
    };
    var hosts: usize = 0;
    var lines = std.mem.splitScalar(u8, @embedFile("run.zig"), '\n');
    while (lines.next()) |l| {
        const kind = ".kind = .host }, // ";
        const at = std.mem.indexOf(u8, l, kind) orelse continue;
        if (std.mem.indexOf(u8, l, "    .{ .code = 0x") != 0) continue; // this test's own lines
        const named = l[at + kind.len ..];
        const m0 = (std.mem.indexOf(u8, l, ".mnemonic = \"") orelse return error.TestUnexpectedResult) + ".mnemonic = \"".len;
        const mnemonic = l[m0 .. std.mem.indexOfScalarPos(u8, l, m0, '"') orelse return error.TestUnexpectedResult];
        var found = false;
        inline for (files) |f| {
            if (std.mem.eql(u8, named, f[0])) {
                for (f[1]) |n| found = found or std.mem.eql(u8, n, mnemonic);
            }
        }
        errdefer std.debug.print("{s}: {s} does not list it\n", .{ mnemonic, named });
        try testing.expect(found);
        const op = for (0..operand.opcode_count) |c| {
            if (std.mem.eql(u8, opcode(@intCast(c)).?.mnemonic, mnemonic)) break opcode(@intCast(c)).?;
        } else return error.TestUnexpectedResult;
        try testing.expect(op.kind == .host);
        hosts += 1;
    }
    try testing.expectEqual(71, hosts);
}

test "a job of move, a taken jump and eoj: the trace lines and Outcome.done" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("move", .{ .reg_ab = reg.B0 }, .{ .imm8 = 1 }) // 0xA0, 4 bytes
        .op("jump", .{ .imm32 = 4 }, .none) // 0xA4, 6 bytes: over the next move, to 0xAE
        .op("move", .{ .reg_ab = reg.B0 }, .{ .imm8 = 2 }) // 0xAA, skipped
        .op("eoj", .none, .none); // 0xAE
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    try testing.expectEqual(Outcome.done, try t.run(.{}));
    try testing.expectEqualStrings(
        \\>000000A0: move B0: $0, #$1.B
        \\<000000A4: move B0: $1, #$1.B
        \\>000000A4: jump #$AE.L
        \\<000000AE: jump #$AE.L
        \\>000000AE: eoj
        \\<000000B0: eoj
        \\
    , t.out.written());
    try testing.expectEqual(1, t.m.ints[0]);
    try testing.expect(t.m.job_end);
    // The trace writer is the job's only: the machine's is restored after it.
    try testing.expectEqual(null, t.m.trace);
}

test "an opcode byte above 0xB7 is failed with upstream's message and writes no trace line" {
    const t = try Rig.create(&.{ 0xB8, 0x00 });
    defer t.destroy();
    const o = try t.run(.{});
    try testing.expectEqualStrings("executeJob: Opcode out of range", o.failed);
    try testing.expectEqualStrings("", t.out.written());
}

test "an opcode upstream does not implement is failed: Function not implemented" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("jtsr", .{ .imm32 = 0 }, .none);
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    const o = try t.run(.{});
    try testing.expectEqualStrings("executeJob: Function not implemented", o.failed);
    try testing.expectEqualStrings("", t.out.written());
    // Even with a host: upstream has no function to call.
    var calls: u32 = 0;
    const host: Host = .{ .ctx = &calls, .execFn = CountingHost.exec };
    t.m.pc = 0xA0;
    const o2 = try t.run(.{ .host = host });
    try testing.expectEqualStrings("executeJob: Function not implemented", o2.failed);
    try testing.expectEqual(0, calls);
}

const CountingHost = struct {
    fn exec(ctx: *anyopaque, m: *Machine, op: *const Opcode, ins: *const Instruction) HostError!void {
        _ = m;
        _ = op;
        _ = ins;
        const calls: *u32 = @ptrCast(@alignCast(ctx));
        calls.* += 1;
    }
};

test "a host opcode with no host is not_ported with its code and address, after its > line" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("nop", .none, .none) // 0xA0
        .op("ergb", .{ .imm_str = "X\x00" }, .{ .imm8 = 1 }) // 0xA2
        .op("eoj", .none, .none);
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    const o = try t.run(.{});
    try testing.expectEqual(Outcome{ .not_ported = .{ .opcode = 0x34, .addr = 0xA2 } }, o);
    try testing.expectEqualStrings(
        \\>000000A0: nop
        \\<000000A2: nop
        \\>000000A2: ergb #"X", #$1.B
        \\
    , t.out.written());
    // A host runs it, and the job goes on to its end.
    var calls: u32 = 0;
    t.m.pc = 0xA0;
    try testing.expectEqual(Outcome.done, try t.run(.{ .host = .{ .ctx = &calls, .execFn = CountingHost.exec } }));
    try testing.expectEqual(1, calls);
}

test "a host that returns Canceled ends the job as cancelled, after the opcode's > line and with no < line" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("xconnect", .none, .none) // 0xA0
        .op("eoj", .none, .none);
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    const Cancelling = struct {
        fn exec(_: *anyopaque, _: *Machine, _: *const Opcode, _: *const Instruction) HostError!void {
            return error.Canceled;
        }
    };
    var unused: u8 = 0;
    try testing.expectEqual(Outcome.cancelled, try t.run(.{ .host = .{ .ctx = &unused, .execFn = Cancelling.exec } }));
    try testing.expectEqualStrings(">000000A0: xconnect\n", t.out.written());
    try testing.expect(!t.m.job_end);
    // No EDIABAS error is set and nothing is failed.
    try testing.expectEqual(errors.err_none, t.m.error_last);
    try testing.expectEqualStrings("", t.m.failure);
}

test "a jump to itself stops at max_steps" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("jump", .{ .imm32 = @bitCast(@as(i32, -6)) }, .none); // to itself
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    try testing.expectEqual(Outcome.step_limit, try runJob(&t.m, .{ .max_steps = 1000 }));
    try testing.expectEqual(0xA0, t.m.pc);
    // max_steps 0: not one step.
    try testing.expectEqual(Outcome.step_limit, try t.run(.{ .max_steps = 0 }));
    try testing.expectEqualStrings("", t.out.written());
}

test "a jump outside the file is failed" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("jump", .{ .imm32 = 0x7FFF_0000 }, .none);
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    const o = try t.run(.{});
    try testing.expectEqualStrings("ReadAndDecryptBytes", o.failed);
    // And a pc that wraps past the end of the address space.
    var b = assemble(arena.allocator());
    _ = b.op("jump", .{ .imm32 = 0xFFFF_FF00 }, .none);
    const u = try Rig.create(b.bytes());
    defer u.destroy();
    try testing.expectEqualStrings("ReadAndDecryptBytes", (try u.run(.{})).failed);
}

test "push until the stack cap is failed, not memory growth" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("push", .{ .reg_l = reg.L0 }, .none) // 0xA0, 3 bytes
        .op("jump", .{ .imm32 = @bitCast(@as(i32, -9)) }, .none); // back to 0xA0
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    const o = try runJob(&t.m, .{ .max_steps = 1_000_000 });
    try testing.expectEqualStrings("stack: more than 65536 bytes pushed", o.failed);
    try testing.expectEqual(Machine.stack_cap, t.m.stack.items.len);
}

test "eerr with a trap bit set raises that bit's error; with none it raises BIP_0000" {
    // OpEerr (EdOperations.cs:526): with _errorTrapBitNr >= 0, the error _trapBitDict holds for
    // that bit, else BIP_0000; with no trap bit (-1), nothing.
    const cases = [_]struct { bit: u8, raised: ?errors.Code }{
        .{ .bit = 6, .raised = errors.fromName("EDIABAS_BIP_0006").? },
        .{ .bit = 11, .raised = errors.ifh_0001 },
        .{ .bit = 29, .raised = errors.ifh_0074 },
        .{ .bit = 1, .raised = errors.bip_0000 }, // no error has bit 1
        .{ .bit = 0, .raised = errors.bip_0000 }, // sett #0 is bit 0x40000000: none has it
    };
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    for (cases) |c| {
        var a = assemble(arena.allocator());
        _ = a.op("sett", .{ .imm8 = c.bit }, .none).op("eerr", .none, .none).op("eoj", .none, .none);
        const t = try Rig.create(a.bytes());
        defer t.destroy();
        const o = try t.run(.{});
        try testing.expectEqual(Outcome{ .raised = c.raised.? }, o);
        // Raised with RaiseError: no SetError line, and no "<" line for eerr.
        try testing.expect(std.mem.endsWith(u8, t.out.written(), ">000000A3: eerr\n"));
    }
    // No trap bit: eerr does nothing.
    var a = assemble(arena.allocator());
    _ = a.op("clrt", .none, .none).op("eerr", .none, .none).op("eoj", .none, .none);
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    try testing.expectEqual(Outcome.done, try t.run(.{}));
}

test "a masked error does not end the job: SetError line, trap bit set, jt jumps" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var a = assemble(arena.allocator());
    _ = a.op("settmr", .{ .imm32 = 1 }, .none) // 0xA0: bit 0 masked
        .op("break", .none, .none) // 0xA6: BIP_0008, bit 0
        .op("jt", .{ .imm32 = 4 }, .{ .imm8 = 32 }) // 0xA8: bit 0 read as #32
        .op("move", .{ .reg_ab = reg.B0 }, .{ .imm8 = 2 }) // 0xAF: skipped
        .op("eoj", .none, .none); // 0xB3
    const t = try Rig.create(a.bytes());
    defer t.destroy();
    try testing.expectEqual(Outcome.done, try t.run(.{}));
    try testing.expectEqualStrings(
        \\>000000A0: settmr #$1.L
        \\<000000A6: settmr #$1.L
        \\>000000A6: break
        \\SetError: EDIABAS_BIP_0008
        \\<000000A8: break
        \\>000000A8: jt #$B3.L, #$20.B
        \\<000000B3: jt #$B3.L, #$20.B
        \\>000000B3: eoj
        \\<000000B5: eoj
        \\
    , t.out.written());
    try testing.expectEqual(0, t.m.trap_bit);
    try testing.expectEqual(0, t.m.ints[0]);
    // Unmasked, break ends the job after its ">" line and SetError line.
    t.m.pc = 0xA6;
    t.m.job_end = false;
    t.out.clearRetainingCapacity();
    t.m.trap_mask = 0;
    try testing.expectEqual(Outcome{ .raised = errors.bip_0008 }, try t.run(.{}));
    try testing.expectEqualStrings(
        \\>000000A6: break
        \\SetError: EDIABAS_BIP_0008
        \\
    , t.out.written());
}
