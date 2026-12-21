//! The BEST/2 machine: EdiabasNet's registers (Register, StringData, EdiabasNet.cs:1527 to
//! :1863), flags (Flags, :2161), stack, trap state and errors (SetError and RaiseError, :4140),
//! ported 1:1, quirks included. Opcode handlers (tasks 8 to 12) read and write it through
//! operand.zig; the run loop (task 8) owns the job's flow.
//!
//! Upstream's per-instance state, and where each piece lives here:
//!
//! Kept by the instance across jobs (Machine.init gives upstream's initial value):
//! - _byteRegisters (B0-BF, A0-AF and the I and L views of them): `ints`, zero.
//! - _floatRegisters: `floats`, zero (upstream allocates 16; F0-F7 reach 8).
//! - _arrayMaxBufSize = 1024 (:2504): `array_max_buf_size`. Set per job from the job's
//!   ArraySize, and the string registers grow to it but never shrink (StringData.NewArrayLength,
//!   :1536): `strings[i].data.len` is the largest size any job has asked for.
//! - _floatPrecision = 4 (:2528): `float_precision` (setflt writes it, flt2a reads it).
//! - _tokenSeparator = "" (:2526) and _tokenIndex = 0 (:2527): `token_separator`, `token_index`
//!   (setspc writes them, stoken reads them).
//! - SharedDataDict (:2442), process-wide: `shared`, a SharedMemory the caller owns.
//!
//! Reset by ExecuteJobPrivate before a job's first instruction (:5750), in `beginJob`:
//! _flags.Init(), every string register's ClearData(), _stackList.Clear(), _errorTrapBitNr = -1,
//! _errorTrapMask = 0, _errorCodeLast = ERR_NONE, ArrayMaxBufSize = jobInfo.ArraySize,
//! _pcCounter = JobOffset, _jobEnd = false. The integer and float registers are not reset.
//! _jobStd and _jobStdExit (set around the init, exit and ident jobs, :5466 to :5550) are `kind`;
//! the argument set the job reads (ArgBinary, or ArgBinaryStd for a standard job) is `args`.
//!
//! Left to plan 3 (results, tables, files, the interface, config) and the run loop, not here:
//! _resultDict, _resultSysDict, _resultSetsTemp, _resultSets, _resultsRequestDict,
//! _resultJobStatus, _infoProgressRange/_infoProgressPos/_infoProgressText; _tableFs,
//! _tableIndex, _tableRowIndex, _tableItemBuffer, _tableInfos, _tableInfosExt; _userFilesArray;
//! EdInterfaceClass; _configDict (BipEcuFile and the rest); _requestInit (ergsysi sets it, the
//! run loop runs INITIALISIERUNG on it); _sgbdFileResolveLast (SetError empties it, forcing the
//! next group resolution to reload: the engine's, told through `error_set`); ErrorRaisedFunc,
//! AbortJobFunc, ProgressJobFunc; _argInfo.StringList (GetActiveArgStrings' split of the
//! argument string).

const std = @import("std");
const container = @import("container.zig");
const errors = @import("errors.zig");

/// Raised: an EDIABAS error ended the job (Machine.raised holds it). Failed: any other upstream
/// exception (Machine.failure holds its message). NotPorted: an opcode this engine does not run
/// yet. WriteFailed: the trace writer failed.
pub const OpError = error{ Raised, Failed, NotPorted, OutOfMemory, WriteFailed };
pub const JobKind = enum { own, init, exit, ident };

/// Upstream's Flags (EdiabasNet.cs:2161).
pub const Flags = struct {
    carry: bool = false,
    zero: bool = false,
    sign: bool = false,
    overflow: bool = false,

    /// UpdateFlags (:2175). A length other than 1, 2 or 4 is upstream's
    /// ArgumentOutOfRangeException: InvalidLength, and the flags are left as they were. Flags
    /// does not see the machine, so its three length checks are private: everything else calls
    /// Machine.updateFlags, setOverflow and setCarry, which fail with upstream's message.
    fn update(self: *Flags, value: u32, len: u32) error{InvalidLength}!void {
        const value_mask: u32, const sign_mask: u32 = switch (len) {
            1 => .{ 0x000000FF, 0x00000080 },
            2 => .{ 0x0000FFFF, 0x00008000 },
            4 => .{ 0xFFFFFFFF, 0x80000000 },
            else => return error.InvalidLength,
        };
        self.zero = (value & value_mask) == 0;
        self.sign = (value & sign_mask) != 0;
    }

    /// SetOverflow (:2204): set when both operands have the same sign and the result another.
    fn setOverflow(self: *Flags, v1: u32, v2: u32, result: u32, len: u32) error{InvalidLength}!void {
        const sign_mask: u32 = switch (len) {
            1 => 0x00000080,
            2 => 0x00008000,
            4 => 0x80000000,
            else => return error.InvalidLength,
        };
        if ((v1 & sign_mask) != (v2 & sign_mask)) {
            self.overflow = false;
        } else if ((v1 & sign_mask) == (result & sign_mask)) {
            self.overflow = false;
        } else {
            self.overflow = true;
        }
    }

    /// SetCarry (:2239): the bit just above the length.
    fn setCarry(self: *Flags, value: u64, len: u32) error{InvalidLength}!void {
        const carry_mask: u64 = switch (len) {
            1 => 0x000000100,
            2 => 0x000010000,
            4 => 0x100000000,
            else => return error.InvalidLength,
        };
        self.carry = (value & carry_mask) != 0;
    }

    /// ToValue (:2263): carry 1, zero 2, sign 4, overflow 8.
    pub fn toValue(self: Flags) u32 {
        var v: u32 = 0;
        if (self.carry) v |= 0x01;
        if (self.zero) v |= 0x02;
        if (self.sign) v |= 0x04;
        if (self.overflow) v |= 0x08;
        return v;
    }

    /// FromValue (:2274).
    pub fn fromValue(self: *Flags, v: u32) void {
        self.carry = (v & 0x01) != 0;
        self.zero = (v & 0x02) != 0;
        self.sign = (v & 0x04) != 0;
        self.overflow = (v & 0x08) != 0;
    }
};

/// What Register.GetRawData and Operand.GetRawData return: an EdValueType, an EdFloatType or a
/// byte[]. `bytes` points into the machine (a string register, an instruction's string
/// immediate) and is valid until the machine is next written or the next instruction decoded.
pub const Raw = union(enum) { value: u32, float: f64, bytes: []const u8 };

/// One string register (StringData, :1527): `data` is _data, whose length is the register's
/// capacity, and `length` is _length (always <= data.len).
pub const StringReg = struct {
    data: []u8,
    length: u32 = 0,

    /// GetData(false): the register's bytes.
    pub fn content(self: *const StringReg) []const u8 {
        return self.data[0..self.length];
    }
};

/// A register (Register, :1586): its byte in the code, its type and its index in the type's file.
/// I and L registers are views of `Machine.ints`.
pub const Reg = struct {
    opcode: u8,
    kind: Kind,
    index: u8,

    pub const Kind = enum { ab, i, l, f, s };

    /// GetRegister (:6970) over RegisterList (:1865); null where upstream throws
    /// ("GetRegister: Opcode out of range").
    pub fn fromOpcode(op: u8) ?Reg {
        const k: Kind, const index: u8 = switch (op) {
            0x00...0x0F => .{ .ab, op },
            0x10...0x17 => .{ .i, op - 0x10 },
            0x18...0x1B => .{ .l, op - 0x18 },
            0x1C...0x23 => .{ .s, op - 0x1C },
            0x24...0x2B => .{ .f, op - 0x24 },
            0x2C...0x33 => .{ .s, op - 0x2C + 8 },
            0x80...0x8F => .{ .ab, op - 0x80 + 16 },
            0x90...0x97 => .{ .i, op - 0x90 + 8 },
            0x98...0x9B => .{ .l, op - 0x98 + 4 },
            else => return null,
        };
        return .{ .opcode = op, .kind = k, .index = index };
    }

    /// GetName (:1601): B0-BF, A0-AF, I0-IF, L0-L7, F0-F7, S0-SF.
    pub fn name(self: Reg, buf: *[2]u8) []const u8 {
        const hex = "0123456789ABCDEF";
        buf[0], const n = switch (self.kind) {
            .ab => if (self.index > 15) .{ 'A', self.index - 16 } else .{ 'B', self.index },
            .i => .{ 'I', self.index },
            .l => .{ 'L', self.index },
            .f => .{ 'F', self.index },
            .s => .{ 'S', self.index },
        };
        buf[1] = hex[n & 0xF];
        return buf;
    }

    /// GetDataLen (:1660): 1, 2, 4, 8 for a float, a string's length.
    pub fn dataLen(self: Reg, m: *Machine) u32 {
        return switch (self.kind) {
            .ab => 1,
            .i => 2,
            .l => 4,
            .f => 8,
            .s => m.strings[self.index].length,
        };
    }

    /// GetValueData (:1682): a byte, int or long register's value, little-endian.
    pub fn value(self: Reg, m: *Machine) OpError!u32 {
        return switch (self.kind) {
            .ab, .i, .l => self.intValue(m),
            .f, .s => m.fail("Register.GetValueData: Invalid data type"),
        };
    }

    /// The value of a byte, int or long register; 0 for the other kinds (never asked).
    fn intValue(self: Reg, m: *const Machine) u32 {
        const b = &m.ints;
        return switch (self.kind) {
            .ab => b[self.index],
            .i => std.mem.readInt(u16, b[@as(usize, self.index) * 2 ..][0..2], .little),
            .l => std.mem.readInt(u32, b[@as(usize, self.index) * 4 ..][0..4], .little),
            .f, .s => 0,
        };
    }

    /// GetRawData (:1715).
    pub fn raw(self: Reg, m: *Machine) Raw {
        return switch (self.kind) {
            .ab, .i, .l => .{ .value = self.intValue(m) },
            .f => .{ .float = m.floats[self.index] },
            .s => .{ .bytes = m.strings[self.index].content() },
        };
    }

    /// GetFloatData (:1736).
    pub fn float(self: Reg, m: *Machine) OpError!f64 {
        if (self.kind != .f) return m.fail("Register.GetFloatData: Invalid data type");
        return m.floats[self.index];
    }

    /// GetArrayData(complete) (:1754): the string's bytes, or with `complete` its whole buffer
    /// (the bytes past its length are whatever was left there).
    pub fn array(self: Reg, m: *Machine, complete: bool) OpError![]const u8 {
        if (self.kind != .s) return m.fail("Register.GetArrayData: Invalid data type");
        const s = &m.strings[self.index];
        return if (complete) s.data else s.content();
    }

    /// SetRawData (:1763): a string takes bytes, a float a float, the rest a value.
    pub fn setRaw(self: Reg, m: *Machine, data: Raw) OpError!void {
        switch (self.kind) {
            .s => switch (data) {
                .bytes => |b| return self.setArray(m, b, false),
                else => return m.fail("Register.SetRawData: Invalid type"),
            },
            .f => switch (data) {
                .float => |f| return self.setFloat(m, f),
                else => return m.fail("Register.SetRawData: Invalid type"),
            },
            .ab, .i, .l => switch (data) {
                .value => |v| return self.setValue(m, v),
                else => return m.fail("Register.SetRawData: Invalid type"),
            },
        }
    }

    /// SetValueData (:1791): the register's low bytes of v.
    pub fn setValue(self: Reg, m: *Machine, v: u32) OpError!void {
        const b = &m.ints;
        switch (self.kind) {
            .ab => b[self.index] = @truncate(v),
            .i => std.mem.writeInt(u16, b[@as(usize, self.index) * 2 ..][0..2], @truncate(v), .little),
            .l => std.mem.writeInt(u32, b[@as(usize, self.index) * 4 ..][0..4], v, .little),
            .f, .s => return m.fail("Register.SetValueData: Invalid data type"),
        }
    }

    /// SetFloatData (:1822).
    pub fn setFloat(self: Reg, m: *Machine, v: f64) OpError!void {
        if (self.kind != .f) return m.fail("Register.SetFloatData: Invalid data type");
        m.floats[self.index] = v;
    }

    /// SetArrayData(value, keepLength) (:1836), that is StringData.SetData (:1561): longer than
    /// the register's buffer is SetError(BIP_0001) and nothing changes; else the bytes are copied
    /// to the start of the buffer (the rest of it keeps what it held) and, unless keep_length,
    /// the length becomes theirs. `data` may be a slice of this very register.
    pub fn setArray(self: Reg, m: *Machine, data: []const u8, keep_length: bool) OpError!void {
        if (self.kind != .s) return m.fail("Register.SetArrayData: Invalid data type");
        const s = &m.strings[self.index];
        if (data.len > s.data.len) return m.setError(errors.bip_0001);
        // A source inside the same buffer overlaps the destination: a move, not a copy.
        @memmove(s.data[0..data.len], data);
        if (!keep_length) s.length = @intCast(data.len); // data.len <= s.data.len, a u32
    }

    /// ClearData (:1845): the whole buffer zeroed, the length 0. Upstream's message for another
    /// type is SetArrayData's, copied.
    pub fn clear(self: Reg, m: *Machine) OpError!void {
        if (self.kind != .s) return m.fail("Register.SetArrayData: Invalid data type");
        const s = &m.strings[self.index];
        @memset(s.data, 0);
        s.length = 0;
    }
};

/// The process-wide store shmset writes and shmget reads (EdiabasNet.SharedDataDict, :2442):
/// keys upper-cased as ToUpper(InvariantCulture) upper-cases their Windows-1252 text
/// (EdOperations.cs:2143, :2163). Values are copies the store owns. Emptied as the last engine on
/// it is disposed (attach, detach: upstream's _instanceCount, Net:3176 and :3409).
pub const SharedMemory = struct {
    gpa: std.mem.Allocator,
    entries: std.ArrayList(Entry) = .empty,
    /// Every key's and value's length, summed.
    bytes: usize = 0,
    /// _instanceCount: the engines made on the store and not yet disposed.
    instances: usize = 0,

    /// Caps upstream lacks (its dictionary grows with every new key): a set that would hold more
    /// keys or more bytes is Full, and the store is left as it was.
    pub const max_keys = 1024;
    pub const max_bytes = 16 << 20;

    const Entry = struct { key: []u8, data: []u8 };

    pub fn init(gpa: std.mem.Allocator) SharedMemory {
        return .{ .gpa = gpa };
    }

    pub fn deinit(self: *SharedMemory) void {
        for (self.entries.items) |e| {
            self.gpa.free(e.key);
            self.gpa.free(e.data);
        }
        self.entries.deinit(self.gpa);
    }

    /// An engine is made on the store (the EdiabasNet constructor's _instanceCount++, Net:3176).
    pub fn attach(self: *SharedMemory) void {
        self.instances += 1;
    }

    /// An engine on the store is disposed (Dispose, Net:3409): the last one empties the store
    /// (SharedDataDict.Clear()), so the next engine made starts with nothing in it. A detach
    /// without its attach (an engine disposed twice) is a programming error.
    ///
    /// The store has no lock: every engine on it today runs on one thread. A service that makes
    /// engines on more than one thread must hold one lock around attach, detach, set and get,
    /// as upstream's SharedDataLock does; and one that always keeps an engine alive never
    /// empties the store, which is upstream's rule too.
    pub fn detach(self: *SharedMemory) void {
        std.debug.assert(self.instances > 0);
        self.instances -= 1;
        if (self.instances == 0) self.clear();
    }

    /// Every key and value removed (SharedDataDict.Clear()).
    pub fn clear(self: *SharedMemory) void {
        for (self.entries.items) |e| {
            self.gpa.free(e.key);
            self.gpa.free(e.data);
        }
        self.entries.clearRetainingCapacity();
        self.bytes = 0;
    }

    /// SharedDataDict[key.ToUpper()] = data.
    pub fn set(self: *SharedMemory, key: []const u8, data: []const u8) error{ OutOfMemory, Full }!void {
        const existing = self.find(key);
        const freed = if (existing) |e| e.data.len else 0;
        const added = data.len + if (existing == null) key.len else 0;
        if (existing == null and self.entries.items.len >= max_keys) return error.Full;
        if (self.bytes - freed + added > max_bytes) return error.Full;
        const copy = try self.gpa.dupe(u8, data);
        errdefer self.gpa.free(copy);
        if (existing) |e| {
            self.gpa.free(e.data);
            e.data = copy;
        } else {
            const k = try self.gpa.alloc(u8, key.len);
            errdefer self.gpa.free(k);
            for (key, k) |c, *u| u.* = upper_table[c];
            try self.entries.append(self.gpa, .{ .key = k, .data = copy });
        }
        self.bytes = self.bytes - freed + added;
    }

    /// SharedDataDict.TryGetValue(key.ToUpper()); null when it is not there.
    pub fn get(self: *SharedMemory, key: []const u8) ?[]const u8 {
        return if (self.find(key)) |e| e.data else null;
    }

    fn find(self: *SharedMemory, key: []const u8) ?*Entry {
        for (self.entries.items) |*e| {
            if (e.key.len != key.len) continue;
            for (e.key, key) |a, b| {
                if (a != upper_table[b]) break;
            } else return e;
        }
        return null;
    }

    /// Each Windows-1252 byte's invariant upper case, as a byte (win1252.upper_byte, which
    /// results.zig's keys use too).
    const upper_table = @import("../win1252.zig").upper_byte;
};

/// Before the first beginJob, the unit is this empty file: every read of code is past its end.
const no_unit: container.Unit = .{ .name = "", .data = "", .file_type = 0, .string_size = 1024, .bip_version = 0, .uses = &.{} };

pub const Machine = struct {
    arena: std.mem.Allocator,
    /// _byteRegisters: B0-BF then A0-AF; I and L registers are views of it (Reg.value).
    ints: [32]u8 = @splat(0),
    /// _floatRegisters (F0-F7).
    floats: [8]f64 = @splat(0),
    /// _stringRegisters (S0-SF).
    strings: [16]StringReg,
    /// _flags.
    flags: Flags = .{},
    /// _stackList, as the bytes pushed in order (the top is the last); capped at stack_cap.
    stack: std.ArrayList(u8) = .empty,
    /// _errorTrapMask.
    trap_mask: u32 = 0,
    /// _errorTrapBitNr: -1 when none.
    trap_bit: i32 = -1,
    /// _errorCodeLast.
    error_last: errors.Code = errors.err_none,
    /// The file the running job's code is in (_sgbdFs), and _pcCounter.
    unit: *const container.Unit = &no_unit,
    pc: u32 = 0,
    /// _jobEnd: eoj sets it, the run loop stops on it.
    job_end: bool = false,
    /// _resultJobStatus as eoj sets it (OpEoj, EdOperations.cs:958): a copy of its operand's
    /// string, which points into memory the next instruction reuses (ruling R-jobstatus). Empty
    /// at each job's start; the JobHost hands it to results.Store.job_status. Reused from job to
    /// job, so it never holds more than one status.
    job_status: std.ArrayList(u8) = .empty,
    /// _jobStd (any kind but own) and _jobStdExit (exit).
    kind: JobKind = .own,
    /// The active argument bytes (GetActiveArgBinary).
    args: []const u8 = "",
    /// SharedDataDict.
    shared: *SharedMemory,
    /// The code the last Raised carried (what the job's exception names).
    raised: errors.Code = errors.err_none,
    /// The message of the last Failed.
    failure: []const u8 = "",
    /// SetError was given an error (not ERR_NONE), trapped or not, since the engine last
    /// cleared this. Upstream's SetError then empties _sgbdFileResolveLast (:4156), which is the
    /// engine's (engine.zig), so the next ResolveSgbdFile of the same name looks again.
    error_set: bool = false,
    /// Room for a message failFmt builds; `failure` points into it until the next failFmt.
    failure_buf: [160]u8 = undefined,
    /// Where SetError writes its "SetError: NAME" line (and trace.zig the steps); the run loop
    /// sets it. Null: no trace, and nothing is built for one (as upstream below log level Info).
    trace: ?*std.Io.Writer = null,

    /// _arrayMaxBufSize (:2504): the running job's ArraySize. ArrayMaxSize is one less.
    array_max_buf_size: u32 = 1024,
    /// _floatPrecision (:2528).
    float_precision: u32 = 4,
    /// The CompatMode config property as a2flt reads it (EdOperations.cs:58:
    /// `(int)StringToValue(GetConfigProperty("CompatMode"))`), props.Props.compatMode(). Upstream's
    /// constructor sets it to "1" (EdiabasNet.cs:3245); ops_env.cfgis writes it after each set.
    compat_mode: i32 = 1,
    /// _tokenSeparator (:2526): the bytes of setspc's string. Set through setTokenSeparator.
    token_separator: std.ArrayList(u8) = .empty,
    /// _tokenIndex (:2527).
    token_index: u32 = 0,

    /// The string immediates of the instruction last decoded, arg 0's and arg 1's (operand.zig).
    imm: [2]std.ArrayList(u8) = .{ .empty, .empty },
    /// operand.zig's own: the room its setters (setString, and setRaw through an index) build a
    /// write's bytes in before they reach a register. Nothing else writes it; a handler builds
    /// in `work`. Zig cannot hide a field, so the hazard is removed instead: a setter handed
    /// bytes that lie in this buffer moves them before it writes over them (operand.zig's
    /// scratchHolding; test "a setter given the scratch buffer's own bytes copies before it
    /// writes").
    scratch: std.ArrayList(u8) = .empty,
    /// Room an opcode handler builds a new byte[] in (ops_string.zig, ops_convert.zig,
    /// ops_files.zig's freadln), reused from step to step so a loop does not grow the arena. No
    /// operand accessor touches it, so a handler may pass it to setString, setArray or setRaw,
    /// which copy through `scratch` or into a register.
    work: std.ArrayList(u8) = .empty,

    /// A bound upstream lacks (its Stack<byte> grows without end): a push past it is Failed.
    pub const stack_cap = 65536;
    /// The most bytes a string register may hold (a header's 0x18), a cap upstream lacks. The
    /// largest of the owner's 1,603 SGBDs is 65,536; most leave it at the 1024 default.
    pub const string_size_cap = 1 << 20;

    /// A fresh EdiabasNet's state (field initialisers and constructor, :2457 and :3216): zero
    /// registers, 16 string registers of 1024 bytes, no trap. Everything lives in `arena`.
    pub fn init(arena: std.mem.Allocator, shared: *SharedMemory) error{OutOfMemory}!Machine {
        var strings: [16]StringReg = undefined;
        for (&strings) |*s| s.* = .{ .data = try arena.alloc(u8, 1024) };
        for (&strings) |*s| @memset(s.data, 0);
        return .{ .arena = arena, .strings = strings, .shared = shared };
    }

    /// What ExecuteJobPrivate resets before a job's first instruction (:5750), and nothing else:
    /// the integer and float registers stay. The string registers grow to the unit's string size
    /// if it is larger than they are, never shrink (NewArrayLength, :1536).
    pub fn beginJob(self: *Machine, unit: *const container.Unit, job: *const container.Job, kind: JobKind, args: []const u8) OpError!void {
        self.flags = .{};
        for (&self.strings) |*s| {
            @memset(s.data, 0);
            s.length = 0;
        }
        self.trap_bit = -1;
        self.trap_mask = 0;
        self.error_last = errors.err_none;
        self.stack.clearRetainingCapacity();
        // ArrayMaxBufSize's setter: a size .NET cannot allocate (new byte[n] past int.MaxValue)
        // is its exception.
        if (unit.string_size > std.math.maxInt(i32)) return self.fail("ArrayMaxBufSize: Arithmetic operation resulted in an overflow");
        // The cap upstream lacks: 16 registers of up to 2 GiB each would be allocated and cleared.
        if (unit.string_size > string_size_cap) return self.fail(std.fmt.comptimePrint("string register size above {d} bytes", .{string_size_cap}));
        self.array_max_buf_size = unit.string_size;
        for (&self.strings) |*s| {
            if (unit.string_size > s.data.len) {
                const data = try self.arena.alloc(u8, unit.string_size);
                @memset(data, 0);
                s.data = data;
            }
        }
        self.unit = unit;
        self.pc = job.offset;
        self.job_end = false;
        self.job_status.clearRetainingCapacity();
        self.kind = kind;
        self.args = args;
        self.raised = errors.err_none;
        self.failure = "";
    }

    /// Flags.UpdateFlags (:2175) on this machine's flags; a length other than 1, 2 or 4 is
    /// Failed with upstream's message, the flags unchanged.
    pub fn updateFlags(self: *Machine, value: u32, len: u32) OpError!void {
        self.flags.update(value, len) catch return self.fail("Flags.UpdateFlags: Invalid length");
    }

    /// Flags.SetOverflow (:2204) on this machine's flags; a length other than 1, 2 or 4 is
    /// Failed with upstream's message, the flags unchanged.
    pub fn setOverflow(self: *Machine, v1: u32, v2: u32, result: u32, len: u32) OpError!void {
        self.flags.setOverflow(v1, v2, result, len) catch return self.fail("Flags.SetOverflow: Invalid length");
    }

    /// Flags.SetCarry (:2239) on this machine's flags; a length other than 1, 2 or 4 is Failed
    /// with upstream's message, the flags unchanged.
    pub fn setCarry(self: *Machine, value: u64, len: u32) OpError!void {
        self.flags.setCarry(value, len) catch return self.fail("Flags.SetCarry: Invalid length");
    }

    /// ArrayMaxSize (:2935): _arrayMaxBufSize - 1, unchecked.
    pub fn arrayMaxSize(self: *const Machine) u32 {
        return self.array_max_buf_size -% 1;
    }

    /// SetError (:4140): logs "SetError: NAME" (for ERR_NONE too); for an error, sets the trap
    /// bit (its _trapBitDict entry, else 0) and raises it unless the trap mask has that bit;
    /// ERR_NONE clears the trap bit.
    pub fn setError(self: *Machine, code: errors.Code) OpError!void {
        if (self.trace) |w| {
            try w.writeAll("SetError: ");
            try writeCode(w, code);
            try w.writeByte('\n');
        }
        if (code != errors.err_none) {
            self.error_set = true;
            const bit = errors.trapBit(code);
            self.trap_bit = bit;
            const active = (@as(u32, 1) << bit) & ~self.trap_mask;
            if (active != 0) return self.raise(code);
        } else {
            self.trap_bit = -1;
        }
    }

    /// RaiseError (:4169): in an exit job (_jobStdExit) the error raised is SYS_0018 whatever
    /// was asked; it becomes _errorCodeLast and the job's exception.
    pub fn raise(self: *Machine, code: errors.Code) OpError {
        const raised = if (self.kind == .exit) errors.sys_0018 else code;
        self.error_last = raised;
        self.raised = raised;
        return error.Raised;
    }

    /// Upstream's other exceptions, with upstream's message.
    pub fn fail(self: *Machine, comptime message: []const u8) OpError {
        self.failure = message;
        return error.Failed;
    }

    /// Upstream's other exceptions, with a message that carries a value (.NET's own formatted
    /// messages). A message longer than the room is cut at its end, so callers format ASCII only
    /// (a cut could split a UTF-8 sequence); today's one caller formats an i32.
    pub fn failFmt(self: *Machine, comptime fmt: []const u8, args: anytype) OpError {
        self.failure = std.fmt.bufPrint(&self.failure_buf, fmt, args) catch &self.failure_buf;
        return error.Failed;
    }

    /// _stackList.Push, with the cap upstream lacks.
    pub fn push(self: *Machine, b: u8) OpError!void {
        if (self.stack.items.len >= stack_cap) return self.fail("stack: more than 65536 bytes pushed");
        try self.stack.append(self.arena, b);
    }

    /// _stackList.Pop: an empty stack is .NET's InvalidOperationException.
    pub fn pop(self: *Machine) OpError!u8 {
        return self.stack.pop() orelse self.fail("Stack empty.");
    }

    /// setspc's `ediabas._tokenSeparator = …`, kept in a buffer the machine reuses.
    pub fn setTokenSeparator(self: *Machine, bytes: []const u8) error{OutOfMemory}!void {
        self.token_separator.clearRetainingCapacity();
        try self.token_separator.appendSlice(self.arena, bytes);
    }
};

/// `{0}` of an ErrorCodes: its name, or the number where it has none.
pub fn writeCode(w: *std.Io.Writer, code: errors.Code) error{WriteFailed}!void {
    if (errors.name(code)) |n| return w.writeAll(n);
    return w.print("{d}", .{@intFromEnum(code)});
}

const testing = std.testing;
const reg = @import("../testing/best_asm.zig").reg;

/// A machine over an arena, with its shared memory, for the tests.
const TestMachine = struct {
    arena: std.heap.ArenaAllocator,
    shared: SharedMemory,
    m: Machine,

    fn create() !*TestMachine {
        const t = try testing.allocator.create(TestMachine);
        t.arena = .init(testing.allocator);
        t.shared = .init(testing.allocator);
        t.m = try .init(t.arena.allocator(), &t.shared);
        return t;
    }

    fn destroy(t: *TestMachine) void {
        t.shared.deinit();
        t.arena.deinit();
        testing.allocator.destroy(t);
    }
};

fn testUnit(string_size: u32) container.Unit {
    return .{ .name = "t.prg", .data = "", .file_type = 1, .string_size = string_size, .bip_version = 0, .uses = &.{} };
}

test "I and L registers are views of the byte file" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    try Reg.fromOpcode(reg.L0).?.setValue(m, 0x44332211);
    try testing.expectEqualSlices(u8, &.{ 0x11, 0x22, 0x33, 0x44 }, m.ints[0..4]);
    try testing.expectEqual(0x2211, try Reg.fromOpcode(reg.I0).?.value(m));
    try testing.expectEqual(0x4433, try Reg.fromOpcode(reg.I1).?.value(m));
    try testing.expectEqual(0x33, try Reg.fromOpcode(reg.B2).?.value(m));
    // A0 is byte 16; I8 is A0-A1; L4 is A0-A3.
    try Reg.fromOpcode(reg.A0).?.setValue(m, 0x1AB);
    try testing.expectEqual(0xAB, m.ints[16]);
    try Reg.fromOpcode(reg.A1).?.setValue(m, 0xCD);
    try testing.expectEqual(0xCDAB, try Reg.fromOpcode(reg.I8).?.value(m));
    try Reg.fromOpcode(reg.L4).?.setValue(m, 0x87654321);
    try testing.expectEqualSlices(u8, &.{ 0x21, 0x43, 0x65, 0x87 }, m.ints[16..20]);
    try testing.expectEqual(0x21, try Reg.fromOpcode(reg.A0).?.value(m));
    // The last views reach the file's end: IF is bytes 30-31, L7 bytes 28-31, AF byte 31.
    try Reg.fromOpcode(reg.L7).?.setValue(m, 0xDDCCBBAA);
    try testing.expectEqual(0xDDCC, try Reg.fromOpcode(reg.IF).?.value(m));
    try testing.expectEqual(0xDD, try Reg.fromOpcode(reg.AF).?.value(m));
    // An I register written keeps the bytes beside it.
    try Reg.fromOpcode(reg.I0).?.setValue(m, 0xFFFF_0000);
    try testing.expectEqual(0x44330000, try Reg.fromOpcode(reg.L0).?.value(m));
}

test "registers: every number upstream has, by name; the gaps are null" {
    var buf: [2]u8 = undefined;
    const names = [_]struct { u8, []const u8 }{
        .{ reg.B0, "B0" }, .{ reg.BF, "BF" }, .{ reg.I0, "I0" }, .{ reg.I7, "I7" },
        .{ reg.L0, "L0" }, .{ reg.L3, "L3" }, .{ reg.S0, "S0" }, .{ reg.S7, "S7" },
        .{ reg.F0, "F0" }, .{ reg.F7, "F7" }, .{ reg.S8, "S8" }, .{ reg.SF, "SF" },
        .{ reg.A0, "A0" }, .{ reg.AF, "AF" }, .{ reg.I8, "I8" }, .{ reg.IF, "IF" },
        .{ reg.L4, "L4" }, .{ reg.L7, "L7" },
    };
    for (names) |n| try testing.expectEqualStrings(n[1], Reg.fromOpcode(n[0]).?.name(&buf));
    for ([_]u8{ 0x34, 0x7F, 0x9C, 0xFF }) |op| try testing.expectEqual(null, Reg.fromOpcode(op));
}

test "flags: update, overflow and carry for lengths 1, 2 and 4" {
    var f: Flags = .{};
    // UpdateFlags (EdiabasNet.cs:2175): zero and sign within the length's mask.
    try f.update(0x100, 1);
    try testing.expect(f.zero and !f.sign);
    try f.update(0x80, 1);
    try testing.expect(!f.zero and f.sign);
    try f.update(0x10000, 2);
    try testing.expect(f.zero and !f.sign);
    try f.update(0x8000, 2);
    try testing.expect(!f.zero and f.sign);
    try f.update(0, 4);
    try testing.expect(f.zero and !f.sign);
    try f.update(0x80000000, 4);
    try testing.expect(!f.zero and f.sign);
    try testing.expectError(error.InvalidLength, f.update(0, 3));
    try testing.expect(!f.zero and f.sign); // unchanged by the failed call

    // SetOverflow (:2204): operands of one sign, a result of the other.
    try f.setOverflow(0x7F, 0x01, 0x80, 1);
    try testing.expect(f.overflow);
    try f.setOverflow(0x80, 0x01, 0x81, 1); // operands' signs differ
    try testing.expect(!f.overflow);
    try f.setOverflow(0x01, 0x01, 0x02, 1); // result keeps the sign
    try testing.expect(!f.overflow);
    try f.setOverflow(0x8000, 0x8000, 0x0000, 2);
    try testing.expect(f.overflow);
    try f.setOverflow(0x8000, 0x8000, 0x10000, 2); // bit 16 is outside a word
    try testing.expect(f.overflow);
    try f.setOverflow(0x7FFFFFFF, 1, 0x80000000, 4);
    try testing.expect(f.overflow);
    try f.setOverflow(0xFFFFFFFF, 1, 0, 4);
    try testing.expect(!f.overflow);
    try testing.expectError(error.InvalidLength, f.setOverflow(0, 0, 0, 8));

    // SetCarry (:2239): the bit above the length.
    try f.setCarry(0x100, 1);
    try testing.expect(f.carry);
    try f.setCarry(0xFF, 1);
    try testing.expect(!f.carry);
    try f.setCarry(0x10000, 2);
    try testing.expect(f.carry);
    try f.setCarry(0x100, 2);
    try testing.expect(!f.carry);
    try f.setCarry(0x100000000, 4);
    try testing.expect(f.carry);
    try f.setCarry(0x200000000, 4); // only bit 32 counts
    try testing.expect(!f.carry);
    try testing.expectError(error.InvalidLength, f.setCarry(0, 0));
}

test "updateFlags: a length other than 1, 2 or 4 is Failed with UpdateFlags' message, the flags unchanged" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    try m.updateFlags(0x80, 1);
    try testing.expectError(error.Failed, m.updateFlags(0, 3));
    try testing.expectEqualStrings("Flags.UpdateFlags: Invalid length", m.failure);
    try testing.expect(!m.flags.zero and m.flags.sign);
}

test "setOverflow: a length other than 1, 2 or 4 is Failed with SetOverflow's message, the flag unchanged" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    try m.setOverflow(0x7F, 0x01, 0x80, 1);
    try testing.expectError(error.Failed, m.setOverflow(0, 0, 0, 8));
    try testing.expectEqualStrings("Flags.SetOverflow: Invalid length", m.failure);
    try testing.expect(m.flags.overflow);
}

test "setCarry: a length other than 1, 2 or 4 is Failed with SetCarry's message, the flag unchanged" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    try m.setCarry(0x100, 1);
    try testing.expectError(error.Failed, m.setCarry(0x100, 0));
    try testing.expectEqualStrings("Flags.SetCarry: Invalid length", m.failure);
    try testing.expect(m.flags.carry);
}

test "flags to a value and back" {
    // ToValue (:2263), FromValue (:2274).
    var f: Flags = .{ .carry = true };
    try testing.expectEqual(1, f.toValue());
    f = .{ .zero = true };
    try testing.expectEqual(2, f.toValue());
    f = .{ .sign = true };
    try testing.expectEqual(4, f.toValue());
    f = .{ .overflow = true };
    try testing.expectEqual(8, f.toValue());
    f.fromValue(0xF5); // bits above 3 are ignored
    try testing.expectEqual(Flags{ .carry = true, .zero = false, .sign = true, .overflow = false }, f);
    try testing.expectEqual(5, f.toValue());
}

test "beginJob clears strings, flags, the stack and the trap state, and keeps the integer and float registers" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const unit = testUnit(1024);
    const job: container.Job = .{ .name = "J", .unit = 0, .offset = 0x1234 };
    try m.beginJob(&unit, &job, .own, "");
    m.ints[3] = 7;
    m.floats[2] = 1.5;
    try Reg.fromOpcode(reg.S1).?.setArray(m, "abc", false);
    m.flags = .{ .carry = true, .zero = true };
    try m.push(9);
    m.trap_mask = 0xFF;
    m.trap_bit = 3;
    m.error_last = errors.bip_0002;
    m.job_end = true;
    m.float_precision = 7;
    try m.setTokenSeparator(";");
    m.token_index = 2;

    const exit_job: container.Job = .{ .name = "ENDE", .unit = 0, .offset = 0x40 };
    try m.beginJob(&unit, &exit_job, .exit, "xy");
    try testing.expectEqual(7, m.ints[3]);
    try testing.expectEqual(1.5, m.floats[2]);
    try testing.expectEqual(0, m.strings[1].length);
    try testing.expect(std.mem.allEqual(u8, m.strings[1].data, 0));
    try testing.expectEqual(Flags{}, m.flags);
    try testing.expectEqual(0, m.stack.items.len);
    try testing.expectEqual(0, m.trap_mask);
    try testing.expectEqual(-1, m.trap_bit);
    try testing.expectEqual(errors.err_none, m.error_last);
    try testing.expectEqual(0x40, m.pc);
    try testing.expect(!m.job_end);
    try testing.expectEqual(JobKind.exit, m.kind);
    try testing.expectEqualStrings("xy", m.args);
    // Not ExecuteJobPrivate's to reset: the instance's own.
    try testing.expectEqual(7, m.float_precision);
    try testing.expectEqualStrings(";", m.token_separator.items);
    try testing.expectEqual(2, m.token_index);
}

test "a job's string registers have its file's string size" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    try testing.expectEqual(1024, m.strings[0].data.len);
    try testing.expectEqual(1023, m.arrayMaxSize());
    const big = testUnit(2048);
    const small = testUnit(512);
    const job: container.Job = .{ .name = "J", .unit = 0, .offset = 0 };
    try m.beginJob(&big, &job, .own, "");
    try testing.expectEqual(2048, m.array_max_buf_size);
    try testing.expectEqual(2047, m.arrayMaxSize());
    for (m.strings) |s| try testing.expectEqual(2048, s.data.len);
    // NewArrayLength (:1536) only grows: a smaller job keeps the larger buffers, while its
    // ArrayMaxSize is its own.
    try m.beginJob(&small, &job, .own, "");
    try testing.expectEqual(512, m.array_max_buf_size);
    try testing.expectEqual(511, m.arrayMaxSize());
    for (m.strings) |s| try testing.expectEqual(2048, s.data.len);
}

test "setError: a masked error sets the trap bit and returns; an unmasked one is Raised with the code; each writes its SetError line to the trace writer" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    m.trace = &out.writer;

    m.trap_mask = 1 << 10;
    try m.setError(errors.bip_0010); // trap bit 10, masked
    try testing.expectEqual(10, m.trap_bit);
    try testing.expectEqual(errors.err_none, m.raised);

    m.trap_mask = 0;
    try testing.expectError(error.Raised, m.setError(errors.bip_0011)); // trap bit 8
    try testing.expectEqual(8, m.trap_bit);
    try testing.expectEqual(errors.bip_0011, m.raised);
    try testing.expectEqual(errors.bip_0011, m.error_last);

    try m.setError(errors.err_none); // logged too; clears the trap bit
    try testing.expectEqual(-1, m.trap_bit);

    // A number with no name is logged as its digits, as .NET's {0} of the enum.
    m.trap_mask = 1;
    try m.setError(@enumFromInt(9999));

    // The lines as the reference trace has them (policy/cases/golden/trace-offline.txt.gz).
    try testing.expectEqualStrings(
        \\SetError: EDIABAS_BIP_0010
        \\SetError: EDIABAS_BIP_0011
        \\SetError: EDIABAS_ERR_NONE
        \\SetError: 9999
        \\
    , out.written());
}

test "setError of a code with no trap bit uses bit 0" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    m.trap_mask = 1;
    try m.setError(errors.bip_0001);
    try testing.expectEqual(0, m.trap_bit);
    m.trap_mask = 0xFFFF_FFFE;
    try testing.expectError(error.Raised, m.setError(errors.bip_0001));
    try testing.expectEqual(errors.bip_0001, m.raised);
}

test "raise in an exit job is SYS_0018" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const unit = testUnit(1024);
    const job: container.Job = .{ .name = "ENDE", .unit = 0, .offset = 0 };
    try m.beginJob(&unit, &job, .exit, "");
    try testing.expectEqual(error.Raised, m.raise(errors.bip_0002));
    try testing.expectEqual(errors.sys_0018, m.raised);
    try testing.expectEqual(errors.sys_0018, m.error_last);
    // Through SetError too.
    try testing.expectError(error.Raised, m.setError(errors.bip_0009));
    try testing.expectEqual(errors.sys_0018, m.raised);
    // An init or ident job raises the code itself.
    try m.beginJob(&unit, &job, .init, "");
    try testing.expectEqual(error.Raised, m.raise(errors.bip_0002));
    try testing.expectEqual(errors.bip_0002, m.raised);
}

test "a string longer than its register is BIP_0001, as StringData.SetData" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const s0 = Reg.fromOpcode(reg.S0).?;
    try s0.setArray(m, "keep", false);
    var long: [1025]u8 = @splat('x');
    m.trap_mask = 1; // BIP_0001 has no trap bit of its own: bit 0
    try s0.setArray(m, &long, false);
    try testing.expectEqual(0, m.trap_bit);
    try testing.expectEqualStrings("keep", m.strings[0].content());
    // Exactly the buffer's length fits (the buffer, not ArrayMaxSize, bounds SetData).
    try s0.setArray(m, long[0..1024], false);
    try testing.expectEqual(1024, m.strings[0].length);
    m.trap_mask = 0;
    try testing.expectError(error.Raised, s0.setArray(m, &long, false));
    try testing.expectEqual(errors.bip_0001, m.raised);
}

test "SetData keeps the bytes past a shorter string; keepLength keeps the length" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const s0 = Reg.fromOpcode(reg.S0).?;
    try s0.setArray(m, "abcdef", false);
    try s0.setArray(m, "XY", false);
    try testing.expectEqualStrings("XY", m.strings[0].content());
    try testing.expectEqualStrings("XYcdef", m.strings[0].data[0..6]);
    try s0.setArray(m, "Q", true);
    try testing.expectEqualStrings("QY", m.strings[0].content());
    // A source inside the same register.
    try s0.setArray(m, m.strings[0].data[2..5], false);
    try testing.expectEqualStrings("cde", m.strings[0].content());
}

test "register accessors of the wrong type are upstream's failures" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const s0 = Reg.fromOpcode(reg.S0).?;
    const f0 = Reg.fromOpcode(reg.F0).?;
    const b0 = Reg.fromOpcode(reg.B0).?;
    try testing.expectError(error.Failed, s0.value(m));
    try testing.expectEqualStrings("Register.GetValueData: Invalid data type", m.failure);
    try testing.expectError(error.Failed, f0.setValue(m, 1));
    try testing.expectError(error.Failed, b0.float(m));
    try testing.expectError(error.Failed, b0.array(m, false));
    try testing.expectError(error.Failed, f0.setRaw(m, .{ .value = 1 }));
    try testing.expectEqualStrings("Register.SetRawData: Invalid type", m.failure);
    try testing.expectError(error.Failed, b0.clear(m));
    try f0.setRaw(m, .{ .float = 2.5 });
    try testing.expectEqual(2.5, try f0.float(m));
    try testing.expectEqual(Raw{ .float = 2.5 }, f0.raw(m));
}

test "a register of another kind: each typed read or write fails with upstream's message, the register unchanged" {
    // Register.GetFloatData (:1736), SetValueData (:1791), SetFloatData (:1822), SetArrayData
    // (:1836) and ClearData (:1845, SetArrayData's message). The operand and handler paths pick
    // the call by the register's kind, so these are reached here directly.
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const l0 = Reg.fromOpcode(reg.L0).?;
    const f0 = Reg.fromOpcode(reg.F0).?;
    const s0 = Reg.fromOpcode(reg.S0).?;
    try l0.setValue(m, 0x11223344);
    m.floats[0] = 1.5;
    try s0.setArray(m, "ab", false);
    try testing.expectError(error.Failed, l0.float(m));
    try testing.expectEqualStrings("Register.GetFloatData: Invalid data type", m.failure);
    for ([_]Reg{ f0, s0 }) |r| {
        try testing.expectError(error.Failed, r.setValue(m, 7));
        try testing.expectEqualStrings("Register.SetValueData: Invalid data type", m.failure);
    }
    for ([_]Reg{ l0, s0 }) |r| {
        try testing.expectError(error.Failed, r.setFloat(m, 2.5));
        try testing.expectEqualStrings("Register.SetFloatData: Invalid data type", m.failure);
    }
    for ([_]Reg{ l0, f0 }) |r| {
        try testing.expectError(error.Failed, r.setArray(m, "x", false));
        try testing.expectEqualStrings("Register.SetArrayData: Invalid data type", m.failure);
        m.failure = "";
        try testing.expectError(error.Failed, r.clear(m));
        try testing.expectEqualStrings("Register.SetArrayData: Invalid data type", m.failure);
    }
    try testing.expectEqual(0x11223344, l0.intValue(m));
    try testing.expectEqual(1.5, m.floats[0]);
    try testing.expectEqualStrings("ab", m.strings[0].content());
}

test "the stack holds 65536 bytes; popping an empty one is Failed" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    try testing.expectError(error.Failed, m.pop());
    try testing.expectEqualStrings("Stack empty.", m.failure);
    for (0..Machine.stack_cap) |i| try m.push(@truncate(i));
    try testing.expectError(error.Failed, m.push(0));
    try testing.expectEqual(0xFF, try m.pop());
}

test "a source inside the same register is moved to its start whole, at any distance and length" {
    // The source and the destination overlap, and the destination is the lower: each byte has
    // to be read before it is written over, whatever width the copy works in.
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const s0 = Reg.fromOpcode(reg.S0).?;
    var pattern: [300]u8 = undefined;
    for (&pattern, 0..) |*b, i| b.* = @truncate(i *% 7 +% 1);
    for ([_]usize{ 1, 2, 7, 15, 16, 17, 31, 32, 33, 64, 100 }) |off| {
        for ([_]usize{ 1, 15, 16, 17, 33, 64, 150, 200 }) |len| {
            try s0.setArray(m, &pattern, false);
            try s0.setArray(m, m.strings[0].data[off..][0..len], false);
            try testing.expectEqualSlices(u8, pattern[off..][0..len], m.strings[0].content());
            // The bytes after the moved ones keep what they held.
            try testing.expectEqualSlices(u8, pattern[len..], m.strings[0].data[len..pattern.len]);
        }
    }
}

test "a string register size above the cap fails the job at its start; the cap itself runs" {
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const job: container.Job = .{ .name = "J", .unit = 0, .offset = 0 };
    const over = testUnit(Machine.string_size_cap + 1);
    try testing.expectError(error.Failed, m.beginJob(&over, &job, .own, ""));
    try testing.expectEqualStrings("string register size above 1048576 bytes", m.failure);
    for (m.strings) |s| try testing.expectEqual(1024, s.data.len);
    const at = testUnit(Machine.string_size_cap);
    try m.beginJob(&at, &job, .own, "");
    for (m.strings) |s| try testing.expectEqual(Machine.string_size_cap, s.data.len);
}

test "a string register size past Int32.MaxValue fails the job at its start with ArrayMaxBufSize's overflow" {
    // A header's 0x18 (any u32): .NET's `new byte[n]` cannot take it, before the cap (D13) is
    // asked.
    const t = try TestMachine.create();
    defer t.destroy();
    const m = &t.m;
    const job: container.Job = .{ .name = "J", .unit = 0, .offset = 0 };
    const over = testUnit(@as(u32, std.math.maxInt(i32)) + 1);
    try testing.expectError(error.Failed, m.beginJob(&over, &job, .own, ""));
    try testing.expectEqualStrings("ArrayMaxBufSize: Arithmetic operation resulted in an overflow", m.failure);
    for (m.strings) |s| try testing.expectEqual(1024, s.data.len);
}

test "shared memory: past max_keys or max_bytes a set is Full and changes nothing" {
    var s: SharedMemory = .init(testing.allocator);
    defer s.deinit();
    var name: [4]u8 = undefined;
    for (0..SharedMemory.max_keys) |i| try s.set(std.fmt.bufPrint(&name, "{d}", .{i}) catch unreachable, "v");
    try testing.expectError(error.Full, s.set("NEW", "v"));
    try testing.expectEqual(null, s.get("NEW"));
    // Replacing an existing key's value is not a new key.
    try s.set("0", "w");
    try testing.expectEqualStrings("w", s.get("0").?);

    var b: SharedMemory = .init(testing.allocator);
    defer b.deinit();
    const big = try testing.allocator.alloc(u8, SharedMemory.max_bytes / 2);
    defer testing.allocator.free(big);
    try b.set("A", big);
    try testing.expectError(error.Full, b.set("B", big)); // 1 + 2 * (max/2) + 1 bytes
    try testing.expectEqual(null, b.get("B"));
    try testing.expectEqual(1 + big.len, b.bytes);
    // A replacement counts the old value as freed, so the same size fits again.
    try b.set("a", big);
    try b.set("B", "");
    try testing.expectEqual(SharedMemory.max_bytes / 2 + 2, b.bytes);
    try testing.expectError(error.Full, b.set("C", big));
}

test "shared memory: keys are upper-cased; a missing key is null" {
    var s: SharedMemory = .init(testing.allocator);
    defer s.deinit();
    try testing.expectEqual(null, s.get("ID"));
    try s.set("id", "one");
    try testing.expectEqualStrings("one", s.get("ID").?);
    try testing.expectEqualStrings("one", s.get("Id").?);
    try s.set("ID", "two");
    try testing.expectEqualStrings("two", s.get("id").?);
    try testing.expectEqual(1, s.entries.items.len);
    try testing.expectEqualStrings("ID", s.entries.items[0].key);
    // Windows-1252 letters upper-case as .NET's invariant culture: ä is Ä (0xC4), ÿ is Ÿ (0x9F),
    // š is Š (0x8A); µ has no upper case in Windows-1252 and stays; ß stays.
    try s.set("\xE4\xFF\x9A", "x");
    try testing.expectEqualStrings("x", s.get("\xC4\x9F\x8A").?);
    try testing.expectEqualStrings("\xC4\x9F\x8A", s.entries.items[1].key);
    try s.set("\xB5\xDF", "y");
    try testing.expectEqualStrings("y", s.get("\xB5\xDF").?);
    try testing.expectEqual(null, s.get("\xDF"));
    // The empty key is a key.
    try s.set("", "e");
    try testing.expectEqualStrings("e", s.get("").?);
}
