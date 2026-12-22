//! EdiabasNet's config properties (_configDict, EdiabasNet.cs:2473), ported 1:1 with
//! GetConfigProperty (:3503, :3530) and SetConfigProperty (:3552). Not ediabasd's own config
//! (src/config.zig): these are the names an SGBD reads with cfgig and cfgsg and writes with cfgis,
//! and the ones the engine sets for a run (the job list's `config`).
//!
//! Every text here is Windows-1252 bytes, as the machine's strings are: a name is upper-cased
//! with win1252.upper_byte (upstream's ToUpper(Culture), Culture being InvariantCulture, :2434),
//! and a value is kept as given. A caller with UTF-8 text converts it first.
//!
//! Upstream's dictionary maps a name to a string that may be null: SetConfigProperty adds a name
//! it does not have even when the value is null or empty, and removes a name it has when the new
//! value is null or empty. GetConfigProperty gives null both for a name that is not there and for
//! one that holds null.
//!
//! Left out, because nothing in this engine has them: the constructor's TracePath (set only on
//! Windows, :3256) and CompressTrace (only under COMPRESS_TRACE, which the pinned build does not
//! define); the settings files (EDIABAS.INI, EdiabasLib.config: the engine has no install folder);
//! _lockTrace, which is read from LockTrace once, after the constructor's defaults and those files
//! (:3318), so is always false here; CloseLog on a trace property's change (nothing here opens a
//! trace file: TracePath, IfhTrace, IfhTraceName and AppendTrace are stored and read like any other
//! name); and _disposed.
//!
//! What SetConfigProperty does besides the dictionary is kept as fields the engine reads:
//! `ecu_path` (_ecuPath), `simulation`, `simulation_path`, `unloading`, and the two things it asks
//! of the engine, `close_sgbd` (_closeSgbdFs) and `clear_groups` (ClearGroupMapping), which the
//! engine acts on and clears before it next opens an SGBD or resolves a group.
//!
//! A bound upstream lacks (D19): at most `max_names` names and `max_bytes` bytes of names and
//! values. Overwriting a name's value reuses its room, so a job that writes one name in a loop
//! does not grow; only new names and longer values take more.

const std = @import("std");
const numbers = @import("numbers.zig");
const upper_table = @import("../win1252.zig").upper_byte;

/// EdiabasNet.CallSource (:603): Default (the API) or EdiabasOperation (an opcode).
pub const Source = enum { api, operation };

/// JobRunning: upstream's ArgumentOutOfRangeException("JobRunning", …) for EcuPath, Simulation
/// and SimulationPath while a job runs, thrown after the dictionary has changed. NullValue:
/// upstream's NullReferenceException from StringToValue(null), for Simulation and EDIABASUnload
/// set to null (only the API can give null), also after the dictionary has changed. TooLarge: the
/// cap upstream lacks (D19); nothing has changed.
pub const SetError = error{ OutOfMemory, JobRunning, NullValue, TooLarge };

/// What .NET's message is for the JobRunning refusal (without its "(Parameter …)" suffix, as the
/// interpreter's other ArgumentOutOfRangeException messages are given).
pub const job_running_message = "SetConfigProperty: Job is running";

/// EdiabasNet.EdiabasVersionString (:2532) of EdiabasVersion 0x773 (:595).
pub const ediabas_version = "7.7.3";

pub const Props = struct {
    arena: std.mem.Allocator,
    entries: std.ArrayList(Entry) = .empty,
    /// Bytes allocated for names and values, held against max_bytes.
    bytes: usize = 0,

    /// _ecuPath: EcuPath's value, or the default when that was set empty.
    ecu_path: []const u8 = "",
    /// _ecuPathDefault (:3316): the constructor's EcuPath.
    ecu_path_default: []const u8 = "",
    /// _simulation (:2486).
    simulation: bool = false,
    /// _simulationPath (:2487); null once SimulationPath is set to null.
    simulation_path: ?[]const u8 = "",
    /// The rooms `ecu_path` and `simulation_path` are kept in, reused from one change to the
    /// next, so a path the API changes back and forth takes no new memory.
    ecu_path_room: std.ArrayList(u8) = .empty,
    simulation_path_room: std.ArrayList(u8) = .empty,
    /// _unloading (:2459): EDIABASUnload set to a value that is not 0.
    unloading: bool = false,
    /// _closeSgbdFs = true: the engine closes the open SGBD before the next job (:5634).
    close_sgbd: bool = false,
    /// ClearGroupMapping() was asked for (:3424): the engine clears its group map and the last
    /// resolved name before it next resolves one.
    clear_groups: bool = false,

    /// Caps upstream lacks (D19): a set that would hold more names or allocate more bytes is
    /// TooLarge, and nothing changes.
    pub const max_names = 1024;
    pub const max_bytes = 1 << 20;

    const State = enum { absent, null_value, text };

    /// One name. `state` absent is a name that was removed: its room is kept for when it comes
    /// back.
    const Entry = struct { key: []u8, buf: []u8, len: usize, state: State };

    /// The constructor's defaults (EdiabasNet.cs:3233 to :3253), in its order, EcuPath being
    /// `ecu_path` (upstream's is the assembly's folder).
    pub fn init(arena: std.mem.Allocator, ecu_path: []const u8) error{OutOfMemory}!Props {
        var p: Props = .{ .arena = arena };
        for (defaults) |d| try p.setDefault(d[0], d[1]);
        try p.setDefault("EcuPath", ecu_path);
        p.ecu_path_default = try arena.dupe(u8, p.ecu_path);
        return p;
    }

    /// set outside a job with a value that is not null: only OutOfMemory can come of it, or
    /// TooLarge for an EcuPath past the cap, which is the caller's memory too.
    fn setDefault(self: *Props, name: []const u8, value: []const u8) error{OutOfMemory}!void {
        self.set(name, value, false) catch |e| return switch (e) {
            error.OutOfMemory, error.TooLarge => error.OutOfMemory,
            error.JobRunning, error.NullValue => error.OutOfMemory, // not when job_running is false and value is not null
        };
    }

    /// The names the constructor sets before EcuPath, with their values (:3233).
    pub const defaults = [_][2][]const u8{
        .{ "EdiabasVersion", ediabas_version },
        .{ "Simulation", "0" },
        .{ "BipDebugLevel", "0" },
        .{ "ApiTrace", "0" },
        .{ "IfhTrace", "0" },
        .{ "TraceBuffering", "0" },
        .{ "IfhTraceBuffering", "1" },
        .{ "AppendTrace", "0" },
        .{ "LockTrace", "0" },
        .{ "CompatMode", "1" },
        .{ "UbattHandling", "0" },
        .{ "IgnitionHandling", "0" },
        .{ "ClampHandling", "0" },
        .{ "RetryComm", "1" },
        .{ "SystemResults", "1" },
        .{ "TaskPriority", "0" },
        .{ "EdicApiHandle", "0" },
    };

    /// GetConfigProperty(name, callSource) (:3503): for an opcode, with simulation on, the name
    /// Simulation reads "0" unless SimulationCompat is a number other than 0 (the SGBD is not to
    /// know). Otherwise GetConfigProperty(name) (:3530): the value under the name's upper case,
    /// null when there is none. Valid until the name is next set.
    pub fn get(self: *const Props, name: []const u8, source: Source) ?[]const u8 {
        if (source == .operation and self.simulation and eqlIgnoreCase(name, "Simulation")) {
            var compat: i32 = 0;
            if (self.get("SimulationCompat", .api)) |v| compat = @truncate(numbers.stringToValue(v).value);
            if (compat == 0) return "0";
        }
        const e = self.find(name) orelse return null;
        return switch (e.state) {
            .text => e.buf[0..e.len],
            .absent, .null_value => null,
        };
    }

    /// SetConfigProperty (:3552). A name it has: a value that is null or empty removes it, any
    /// other replaces it. A name it lacks is added, even with null or "". Then, after the
    /// dictionary has changed: EcuPath, Simulation and SimulationPath while a job runs are
    /// JobRunning; otherwise EcuPath sets the path (the default when empty) and, when that differs
    /// ignoring case, asks for the SGBD to close and the group map to clear; Simulation is
    /// StringToValue(value) != 0 and SimulationPath is the value, each asking for the SGBD to close
    /// when it changes; EDIABASUnload with a value other than 0 sets `unloading`.
    pub fn set(self: *Props, name: []const u8, value: ?[]const u8, job_running: bool) SetError!void {
        try self.store(name, value);
        if (eqlIgnoreCase(name, "EcuPath")) {
            if (job_running) return error.JobRunning;
            const path = if (value) |v| (if (v.len == 0) self.ecu_path_default else v) else self.ecu_path_default;
            if (!eqlIgnoreCase(self.ecu_path, path)) {
                self.ecu_path = try self.fill(&self.ecu_path_room, path);
                self.close_sgbd = true;
                self.clear_groups = true;
            }
        }
        if (eqlIgnoreCase(name, "Simulation")) {
            if (job_running) return error.JobRunning;
            const v = value orelse return error.NullValue;
            const on = numbers.stringToValue(v).value != 0;
            if (on != self.simulation) {
                self.simulation = on;
                self.close_sgbd = true;
            }
        }
        if (eqlIgnoreCase(name, "SimulationPath")) {
            if (job_running) return error.JobRunning;
            // string.Compare(a, b, OrdinalIgnoreCase): null equals only null.
            const changed = if (self.simulation_path) |old| (if (value) |v| !eqlIgnoreCase(old, v) else true) else value != null;
            if (changed) {
                self.simulation_path = if (value) |v| try self.fill(&self.simulation_path_room, v) else null;
                self.close_sgbd = true;
            }
        }
        if (eqlIgnoreCase(name, "EDIABASUnload")) {
            const v = value orelse return error.NullValue;
            if (numbers.stringToValue(v).value != 0) self.unloading = true;
        }
    }

    /// `(int)StringToValue(GetConfigProperty("CompatMode", EdiabasOperation))`, 0 when null, as
    /// a2flt reads it (EdOperations.cs:59). Machine.compat_mode holds it for the run loop.
    pub fn compatMode(self: *const Props) i32 {
        const v = self.get("CompatMode", .operation) orelse return 0;
        return @truncate(numbers.stringToValue(v).value);
    }

    /// `StringToValue(GetConfigProperty("SystemResults")) != 0`, false when null
    /// (CreateSystemResultDict, :4627): results.SystemInfo.system_results.
    pub fn systemResults(self: *const Props) bool {
        const v = self.get("SystemResults", .api) orelse return false;
        return numbers.stringToValue(v).value != 0;
    }

    /// Whether a failed transmission is repeated: false only when RetryComm is there and
    /// StringToValue of it is 0 (EdInterfaceObd.cs:3653). The live interface asks.
    pub fn retryComm(self: *const Props) bool {
        const v = self.get("RetryComm", .api) orelse return true;
        return numbers.stringToValue(v).value != 0;
    }

    /// `room` holding `text` (which may be a part of it: an API caller handing back a slice of
    /// what it read), its memory reused.
    fn fill(self: *Props, room: *std.ArrayList(u8), text: []const u8) error{OutOfMemory}![]const u8 {
        try room.ensureTotalCapacity(self.arena, text.len);
        // A text inside the room overlaps it: a move, not a copy.
        room.items.len = text.len;
        @memmove(room.items, text);
        return room.items;
    }

    /// The dictionary's part of SetConfigProperty (:3593 to :3611).
    fn store(self: *Props, name: []const u8, value: ?[]const u8) SetError!void {
        const text = value orelse "";
        if (self.find(name)) |e| {
            switch (e.state) {
                .text, .null_value => {
                    // ContainsKey: replaced, or removed when the value is null or empty.
                    if (text.len == 0) {
                        e.state = .absent;
                        return;
                    }
                    try self.put(e, text);
                    e.state = .text;
                },
                .absent => {
                    // Not in the dictionary: Add(key, value), null included.
                    try self.put(e, text);
                    e.state = if (value == null) .null_value else .text;
                },
            }
            return;
        }
        if (self.entries.items.len >= max_names) return error.TooLarge;
        if (self.bytes + name.len + text.len > max_bytes) return error.TooLarge;
        const key = try self.arena.alloc(u8, name.len);
        for (name, key) |c, *u| u.* = upper_table[c];
        const buf = try self.arena.dupe(u8, text);
        try self.entries.append(self.arena, .{ .key = key, .buf = buf, .len = text.len, .state = if (value == null) .null_value else .text });
        self.bytes += name.len + text.len;
    }

    /// `text` into `e`'s room, which grows (to exactly its length) when it is too small.
    fn put(self: *Props, e: *Entry, text: []const u8) SetError!void {
        if (text.len > e.buf.len) {
            if (self.bytes + text.len > max_bytes) return error.TooLarge;
            e.buf = try self.arena.alloc(u8, text.len);
            self.bytes += text.len;
        }
        // text may be a slice of e.buf itself (an API caller handing back what get gave it).
        @memmove(e.buf[0..text.len], text);
        e.len = text.len;
    }

    fn find(self: *const Props, name: []const u8) ?*Entry {
        for (self.entries.items) |*e| {
            if (e.key.len != name.len) continue;
            for (e.key, name) |k, c| {
                if (k != upper_table[c]) break;
            } else return e;
        }
        return null;
    }
};

/// string.Compare(a, b, OrdinalIgnoreCase) == 0, over Windows-1252 bytes.
fn eqlIgnoreCase(a: []const u8, b: []const u8) bool {
    if (a.len != b.len) return false;
    for (a, b) |x, y| {
        if (upper_table[x] != upper_table[y]) return false;
    }
    return true;
}

const testing = std.testing;

test "defaults: every name the constructor sets, with its value" {
    // Net:3233 to :3253, and fix_host's HOST_CFG in trace-fixtures.txt.gz, which reads each of
    // them (EdiabasVersion "7.7.3", IfhTraceBuffering, CompatMode, RetryComm and SystemResults
    // "1", the rest "0"). EcuPath is the caller's. TracePath (Windows only) and CompressTrace
    // (not compiled in) are not set: HOST_CFG's CompressTrace read leaves its register "unset".
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const p = try Props.init(arena.allocator(), "/ecu");
    const want = [_][2][]const u8{
        .{ "EdiabasVersion", "7.7.3" }, .{ "Simulation", "0" },    .{ "BipDebugLevel", "0" },
        .{ "ApiTrace", "0" },           .{ "IfhTrace", "0" },      .{ "TraceBuffering", "0" },
        .{ "IfhTraceBuffering", "1" },  .{ "AppendTrace", "0" },   .{ "LockTrace", "0" },
        .{ "CompatMode", "1" },         .{ "UbattHandling", "0" }, .{ "IgnitionHandling", "0" },
        .{ "ClampHandling", "0" },      .{ "RetryComm", "1" },     .{ "SystemResults", "1" },
        .{ "TaskPriority", "0" },       .{ "EdicApiHandle", "0" }, .{ "EcuPath", "/ecu" },
    };
    for (want) |w| try testing.expectEqualStrings(w[1], p.get(w[0], .api).?);
    try testing.expectEqual(want.len, p.entries.items.len);
    for (p.entries.items, want) |e, w| {
        try testing.expectEqual(Props.State.text, e.state);
        try testing.expect(eqlIgnoreCase(w[0], e.key)); // in the constructor's order
    }
    for ([_][]const u8{ "TracePath", "CompressTrace", "EdiabasIniPath", "Interface", "IfhTraceName" }) |n| {
        try testing.expectEqual(null, p.get(n, .api));
    }
    try testing.expectEqualStrings("/ecu", p.ecu_path);
    try testing.expectEqualStrings("/ecu", p.ecu_path_default);
    try testing.expect(!p.simulation and !p.unloading);
    try testing.expectEqual(1, p.compatMode());
    try testing.expect(p.systemResults());
    try testing.expect(p.retryComm());
}

test "get: a name is found in any case; Simulation is hidden from an SGBD, not from the caller" {
    // Net:3503 and :3530. Simulation with simulation on reads "0" from an opcode unless
    // SimulationCompat is a number other than 0; the API sees the value.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    try testing.expectEqualStrings("1", p.get("compatmode", .operation).?);
    try testing.expectEqualStrings("1", p.get("COMPATMODE", .api).?);
    try testing.expectEqual(null, p.get("CompatMod", .api));
    // Windows-1252 letters: ä (E4) is found by Ä (C4); ÿ (FF) by Ÿ (9F).
    try p.set("Fix\xE4\xFF", "x", false);
    try testing.expectEqualStrings("x", p.get("FIX\xC4\x9F", .operation).?);
    // Simulation off: an opcode reads it as it is.
    try testing.expectEqualStrings("0", p.get("Simulation", .operation).?);
    try p.set("Simulation", "1", false);
    try testing.expect(p.simulation);
    try testing.expectEqualStrings("1", p.get("Simulation", .api).?);
    try testing.expectEqualStrings("0", p.get("simulation", .operation).?);
    try p.set("SimulationCompat", "0x0", false);
    try testing.expectEqualStrings("0", p.get("Simulation", .operation).?);
    try p.set("SimulationCompat", "2", false);
    try testing.expectEqualStrings("1", p.get("Simulation", .operation).?);
    // Only that name is hidden.
    try p.set("SimulationCompat", "0", false);
    try testing.expectEqualStrings("0", p.get("SimulationCompat", .operation).?);
}

test "set: an empty value removes a name that exists; a missing name is added even with no value" {
    // Net:3593 to :3611. A: added with null (get gives null, as for a missing name); since A is
    // now in the dictionary, "" removes it. B: missing, so "" is added and read back as "".
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    try p.set("A", null, false);
    try testing.expectEqual(null, p.get("A", .api));
    try testing.expectEqual(Props.State.null_value, p.find("A").?.state);
    try p.set("a", "", false);
    try testing.expectEqual(Props.State.absent, p.find("A").?.state);
    try p.set("A", "", false); // missing again: added as ""
    try testing.expectEqualStrings("", p.get("A", .api).?);
    try p.set("B", "", false);
    try testing.expectEqualStrings("", p.get("B", .api).?);
    try p.set("B", null, false); // there: null removes it
    try testing.expectEqual(null, p.get("B", .api));
    // A default removed and set again.
    try p.set("TaskPriority", null, false);
    try testing.expectEqual(null, p.get("TaskPriority", .api));
    try p.set("TaskPriority", "7", false);
    try testing.expectEqualStrings("7", p.get("TaskPriority", .api).?);
    // CompatMode, SystemResults and RetryComm when removed: 0, false, and true.
    try p.set("CompatMode", "", false);
    try p.set("SystemResults", "", false);
    try p.set("RetryComm", "", false);
    try testing.expectEqual(0, p.compatMode());
    try testing.expect(!p.systemResults());
    try testing.expect(p.retryComm());
    try p.set("RetryComm", "0x0", false);
    try testing.expect(!p.retryComm());
    // (int)StringToValue: the low 32 bits.
    try p.set("CompatMode", "0x1FFFFFFFF", false);
    try testing.expectEqual(-1, p.compatMode());
    // EDIABASUnload: a number other than 0 sets unloading; null is upstream's
    // NullReferenceException, after the store.
    try p.set("EDIABASUnload", "0", false);
    try testing.expect(!p.unloading);
    try p.set("ediabasunload", "1", false);
    try testing.expect(p.unloading);
    try testing.expectError(error.NullValue, p.set("Simulation", null, false));
    try testing.expectEqual(null, p.get("Simulation", .api)); // removed before the exception
}

test "quirk: Simulation or EDIABASUnload set to null is removed from the dictionary, then throws" {
    // Net:3594 to :3611 run before the special names: a name that is there is removed by null.
    // Then Simulation's and EDIABASUnload's StringToValue(null) is upstream's
    // NullReferenceException (Net:7205), so the caller sees the error with the name already gone.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    try testing.expectEqualStrings("0", p.get("Simulation", .api).?);
    try testing.expectError(error.NullValue, p.set("Simulation", null, false));
    try testing.expectEqual(null, p.get("Simulation", .api));
    try testing.expectEqual(Props.State.absent, p.find("Simulation").?.state);
    try testing.expect(!p.simulation);
    try p.set("EDIABASUnload", "0", false);
    try testing.expectError(error.NullValue, p.set("EDIABASUnload", null, false));
    try testing.expectEqual(null, p.get("EDIABASUnload", .api));
    try testing.expect(!p.unloading);
    // A name that is not there is added with null, then the same error.
    try testing.expectError(error.NullValue, p.set("Simulation", null, false));
    try testing.expectEqual(Props.State.null_value, p.find("Simulation").?.state);
}

test "set: a value that is a slice of the same name's own room is copied safely" {
    // An API caller may hand back what get gave it, whole or in part: the source and the
    // destination of the copy then overlap.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    try p.set("Fix", "abcdef", false);
    try p.set("Fix", p.get("Fix", .api).?, false);
    try testing.expectEqualStrings("abcdef", p.get("Fix", .api).?);
    try p.set("Fix", p.get("Fix", .api).?[2..], false);
    try testing.expectEqualStrings("cdef", p.get("Fix", .api).?);
    try p.set("Fix", p.get("Fix", .api).?[0..2], false);
    try testing.expectEqualStrings("cd", p.get("Fix", .api).?);
    const room = p.find("Fix").?.buf;
    try p.set("Fix", room[1..5], false); // past the value's end: the room holds "cdefef"
    try testing.expectEqualStrings("defe", p.get("Fix", .api).?);
    // A long value handed back from a few bytes in: the overlap is wider than a copy's step.
    const long = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    try p.set("Fix", long, false);
    try p.set("Fix", p.get("Fix", .api).?[3..], false);
    try testing.expectEqualStrings(long[3..], p.get("Fix", .api).?);
}

test "set: EcuPath, Simulation and SimulationPath during a job are refused as upstream refuses them" {
    // Net:3619, :3642, :3667: the throw comes after the dictionary has changed, so the name holds
    // the new value while the path, the simulation flag and the simulation path stay as they
    // were, and nothing asks for the SGBD to close.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    p.close_sgbd = false;
    p.clear_groups = false;
    try testing.expectError(error.JobRunning, p.set("ecupath", "/other", true));
    try testing.expectEqualStrings("/other", p.get("EcuPath", .api).?);
    try testing.expectEqualStrings("/ecu", p.ecu_path);
    try testing.expectError(error.JobRunning, p.set("Simulation", "1", true));
    try testing.expectEqualStrings("1", p.get("Simulation", .api).?);
    try testing.expect(!p.simulation);
    try testing.expectError(error.JobRunning, p.set("SimulationPath", "/sim", true));
    try testing.expectEqualStrings("/sim", p.get("SimulationPath", .api).?);
    try testing.expectEqualStrings("", p.simulation_path.?);
    try testing.expect(!p.close_sgbd and !p.clear_groups);
    // Any other name, during a job, is set.
    try p.set("IfhTrace", "3", true);
    try testing.expectEqualStrings("3", p.get("IfhTrace", .api).?);
    // Outside a job: EcuPath changes the path (compared ignoring case) and asks for the SGBD to
    // close and the groups to clear; empty is the constructor's path.
    try p.set("EcuPath", "/ECU", false);
    try testing.expect(!p.close_sgbd and !p.clear_groups);
    try p.set("EcuPath", "/other", false);
    try testing.expectEqualStrings("/other", p.ecu_path);
    try testing.expect(p.close_sgbd and p.clear_groups);
    try p.set("EcuPath", "", false);
    try testing.expectEqualStrings("/ecu", p.ecu_path);
    try testing.expectEqual(null, p.get("EcuPath", .api)); // removed from the dictionary
    p.close_sgbd = false;
    try p.set("Simulation", "1", false);
    try testing.expect(p.simulation and p.close_sgbd);
    p.close_sgbd = false;
    try p.set("SimulationPath", "/SIM", false); // the dictionary held "/sim", the field ""
    try testing.expectEqualStrings("/SIM", p.simulation_path.?);
    try testing.expect(p.close_sgbd);
    p.close_sgbd = false;
    try p.set("SimulationPath", "/sim", false);
    try testing.expect(!p.close_sgbd);
    try p.set("SimulationPath", null, false);
    try testing.expectEqual(null, p.simulation_path);
    try testing.expect(p.close_sgbd);
}

test "set: EcuPath and SimulationPath changed over and over reuse their room" {
    // Ruling R-hostgrowth: the config lives as long as the engine, so a path the API changes
    // back and forth must not take new memory each time (the dictionary's values already reuse
    // theirs). The constructor's EcuPath stays what it was.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    var after_20: usize = 0;
    for (0..200) |i| {
        try p.set("EcuPath", if (i % 2 == 0) "/somewhere/else" else "/ecu", false);
        try p.set("SimulationPath", if (i % 2 == 0) "/sim/one" else "/sim/two", false);
        if (i == 19) after_20 = arena.queryCapacity();
    }
    try testing.expectEqual(after_20, arena.queryCapacity());
    try testing.expectEqualStrings("/ecu", p.ecu_path);
    try testing.expectEqualStrings("/sim/two", p.simulation_path.?);
    try p.set("EcuPath", "", false);
    try testing.expectEqualStrings("/ecu", p.ecu_path);
    try testing.expectEqualStrings("/ecu", p.ecu_path_default);
}

test "set: the name cap and the byte cap (D19) refuse a new name and change nothing" {
    // A bound upstream lacks: a job writing new names in a loop would grow without end. A name
    // written over and over keeps its room.
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    var p = try Props.init(arena.allocator(), "/ecu");
    const before = p.bytes;
    for (0..1000) |_| try p.set("Loop", "4294967295", true);
    try testing.expectEqual(before + 4 + 10, p.bytes);
    var name: [8]u8 = undefined;
    var i: usize = p.entries.items.len;
    while (i < Props.max_names) : (i += 1) {
        try p.set(try std.fmt.bufPrint(&name, "N{d}", .{i}), "1", true);
    }
    try testing.expectError(error.TooLarge, p.set("OneMore", "1", true));
    try testing.expectEqual(null, p.get("OneMore", .api));
    try p.set("Loop", "1", true); // a name already there still takes a value
    // The byte cap: a value that would pass it.
    var q = try Props.init(arena.allocator(), "/ecu");
    const big = try arena.allocator().alloc(u8, Props.max_bytes);
    @memset(big, 'x');
    try testing.expectError(error.TooLarge, q.set("Big", big, false));
    try testing.expectError(error.TooLarge, q.set("CompatMode", big, false));
    try testing.expectEqualStrings("1", q.get("CompatMode", .api).?);
    try testing.expectEqual(null, q.get("Big", .api));
}
