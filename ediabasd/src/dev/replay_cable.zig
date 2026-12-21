//! The cable of `ediabasd-replay` (src/dev/replay_main.zig), the Zig engine's dev build on a
//! recording: reference/harness/ediabasd-replay/Program.cs's `ReplaySource` and `ReplayCable`, over the
//! recording opener under src/testing/ (testing/replay.zig). Never part of the installed
//! `ediabasd`: no file it is built from names this one, and its symbol check holds that.
//!
//! The config gains two keys only this build reads (config.loadWith): `"replay"` (required: a
//! recording file, which every open replays from its first event; a file of no bytes is the
//! empty replay, on which every open succeeds and nothing answers; or a folder whose `*.jsonl`
//! files the Lives take in name order, one each, every Live past the last failing as no device)
//! and `"replayStrict"` (optional, true or false). A Live is one per request that runs a live
//! job (preflight P5-F6). Health's cable is `{"state": "replay", "port": <the
//! source>, "latency": null, "holders": []}`, and no holder is ever looked up.
//!
//! What it refuses before anything is opened, each a config error (exit 78):
//! - a state folder that is not its own (rulings P5-F1, P5-R10), judged as the config resolved
//!   it (`stateDir`, else `XDG_STATE_HOME`'s, else HOME's) right after the config loads, before
//!   any command (`unlatch` included) touches it (`stateRefusal`, cli.Setup.state_check): the
//!   default folder under HOME; a folder that holds anything without the marker file
//!   `replay-build` (written when the build first uses an empty or absent folder);
//! - a source that is not a regular file or a folder, a link included (a link is not followed:
//!   no link, FIFO, socket or device node is ever handed to libkline, whose recording open
//!   would open it as it is); in a folder, a `*.jsonl` that is not a regular file (hidden
//!   files, and folders, are skipped);
//! - a recording larger than `max_recording_bytes`;
//! - a `recordDir` inside the Ecu folder or the source folder (each by its real path).
//! Each Live looks again when it begins: a recording that is no longer a regular file within
//! the bound fails that Live's opens as no device, said on stderr. Each Live has one replay,
//! whatever number of sessions it opens (a job that hangs up and connects again), and says once,
//! when it ends (Cable.end), how the replay went: as the .NET build's ReplayCable.Dispose
//! (ruling P5-R37).
//!
//! Not defended: the file changing between the look and libkline's open of it by path (a swap
//! for a link or a device node, or a file that grows past the bound, which libkline then reads
//! whole). Closing that needs libkline to take an open file; the path comes from a developer's
//! config, as testing/replay.zig says.

const std = @import("std");
const ediabasd = @import("ediabasd");
const config = ediabasd.config;
const cable_mod = ediabasd.service.cable;
const replay = ediabasd.testing.replay;
const Allocator = std.mem.Allocator;
const Value = std.json.Value;

/// The config keys this build reads beside the installed engine's.
pub const keys = [_][]const u8{ "replay", "replayStrict" };

/// The largest recording this build loads. libkline reads a recording whole and keeps every
/// line parsed, several times the file's size, at every open (roadmap, "Follow-ups for plan 5,
/// from plan 4"); the .NET replay build has only libkline's own bound (recording.max_load_bytes,
/// 256 MiB; reference/harness/ediabasd-replay/Program.cs has none). 64 MiB is well above any recording made at
/// the car so far.
pub const max_recording_bytes: u64 = 64 * 1024 * 1024;

pub const state_required = "config: this is a replay build; set stateDir (or XDG_STATE_HOME) to a folder of its own";
pub const state_not_own = "config: this is a replay build; its state folder is not a replay build's own (it is not empty and holds no replay-build marker): set stateDir (or XDG_STATE_HOME) to an empty folder";
pub const replay_required = "config: this is a replay build; \"replay\" is required";
pub const strict_not_boolean = "config: \"replayStrict\" must be true or false";
pub const too_large = std.fmt.comptimePrint("config: this is a replay build; a recording is larger than {d} bytes", .{max_recording_bytes});
pub const record_inside = "config: this is a replay build; \"recordDir\" must be a folder outside the Ecu folder and the recording folder";

/// The file a replay build writes into an empty or absent state folder when it first uses it.
pub const marker = "replay-build";

/// What a lenient replay's recording (recordDir) holds after a mismatch: Program.LacksSends.
pub const lacks_sends = "the recording written lacks this send and every later send of the session (the other calls are written): do not replay it strictly";

/// The link's opener, its open's answer and the session it hands back, as service/cable.zig
/// types them (this file names nothing of the link or of libkline).
const Opener = @FieldType(cable_mod.Cable, "opener");
const OpenResult = @typeInfo(@typeInfo(@FieldType(Opener, "openFn")).pointer.child).@"fn".return_type.?;
const SessionPtr = @typeInfo(@typeInfo(@FieldType(Opener, "closeFn")).pointer.child).@"fn".params[1].type.?;

/// A cable that is a recording: the source is a file (every open starts it again; a file of no
/// bytes is the empty replay, on which every open succeeds and nothing answers) or a folder
/// (one *.jsonl per open, in name order; an open past the last fails as no_device).
pub const ReplayCable = struct {
    io: std.Io,
    gpa: Allocator,
    /// The paths below, for the life of the process (no allocator that counts leaks).
    lists: std.heap.ArenaAllocator,
    /// The "replay" value as written: health's port.
    source: []const u8,
    /// A file source; null for a folder.
    file: ?[]const u8,
    /// A folder's recordings, in name order.
    files: []const []const u8,
    strict: bool,
    record_dir: ?[]const u8,
    err: *std.Io.Writer,
    /// How many Lives have begun (Cable.next).
    lives: usize = 0,
    /// The Live's replay, made when it begins and dropped when it ends; null for a Live with
    /// no recording to play.
    inner: ?replay.Replay = null,

    /// Checks `source` as `ReplaySource.FromConfig` does, and more (this file's head): NoSource
    /// for anything but a regular file or a folder of them, TooLarge for a recording above the
    /// bound. `source` and `record_dir` must outlive the cable; `err` gets its stderr lines.
    pub fn init(io: std.Io, gpa: Allocator, source: []const u8, strict: bool, record_dir: ?[]const u8, err: *std.Io.Writer) error{ OutOfMemory, NoSource, TooLarge }!ReplayCable {
        var lists: std.heap.ArenaAllocator = .init(std.heap.page_allocator);
        errdefer lists.deinit();
        const la = lists.allocator();
        var file: ?[]const u8 = null;
        var files: std.ArrayList([]const u8) = .empty;
        // A trailing slash would make the look below follow a link (POSIX), so it is left off.
        const trimmed = std.mem.trimEnd(u8, source, "/");
        const looked = if (trimmed.len == 0) source else trimmed;
        const stat = std.Io.Dir.cwd().statFile(io, looked, .{ .follow_symlinks = false }) catch return error.NoSource;
        switch (stat.kind) {
            .file => {
                if (stat.size > max_recording_bytes) return error.TooLarge;
                file = looked;
            },
            .directory => {
                var dir = std.Io.Dir.cwd().openDir(io, looked, .{ .iterate = true, .follow_symlinks = false }) catch return error.NoSource;
                defer dir.close(io);
                var it = dir.iterate();
                while (it.next(io) catch return error.NoSource) |entry| {
                    if (!std.mem.endsWith(u8, entry.name, ".jsonl") or entry.name[0] == '.') continue;
                    if (entry.kind == .directory) continue;
                    try files.append(la, try std.fs.path.join(la, &.{ looked, entry.name }));
                }
                std.mem.sort([]const u8, files.items, {}, nameOrder);
                for (files.items) |f| try check(io, f);
            },
            else => return error.NoSource,
        }
        return .{
            .io = io,
            .gpa = gpa,
            .lists = lists,
            .source = source,
            .file = file,
            .files = files.items,
            .strict = strict,
            .record_dir = record_dir,
            .err = err,
        };
    }

    pub fn deinit(self: *ReplayCable) void {
        if (self.inner) |*r| r.deinit();
        self.lists.deinit();
        self.* = undefined;
    }

    /// holders: none; health: state "replay", port the source, latency null, holders [].
    pub fn cable(self: *ReplayCable) cable_mod.Cable {
        return .{
            .ctx = self,
            .opener = .{ .ctx = self, .openFn = openFn, .closeFn = closeFn },
            .holdersFn = holdersFn,
            .healthFn = healthFn,
            .nextFn = nextFn,
            .endFn = endFn,
        };
    }

    /// ReplaySource.Next: each Live takes the next recording (a file source: the file again),
    /// looked at once more, and gets a replay of its own: every session the Live opens replays
    /// the recording from its first event, with the first mismatch of any of them kept
    /// (testing/replay.zig, KlineTransport.Replay). A recording that is no longer a regular file
    /// within the bound, and every Live past a folder's last file, get no replay: their opens
    /// fail as no device and open nothing.
    fn nextFn(ctx: *anyopaque) void {
        const self: *ReplayCable = @ptrCast(@alignCast(ctx));
        self.endLive(false);
        const n = self.lives;
        self.lives += 1;
        const path = self.file orelse if (n < self.files.len) self.files[n] else return;
        check(self.io, path) catch |e| {
            // ReplaySource.Next's line, and this build's for its bound.
            switch (e) {
                error.NoSource => self.say("{s} is not a regular file now; this open fails as no device", .{path}),
                error.TooLarge => self.say("{s} is larger than {d} bytes now; this open fails as no device", .{ path, max_recording_bytes }),
            }
            return;
        };
        self.inner = .init(self.gpa, self.io, path, .{ .strict = self.strict, .record_dir = self.record_dir });
    }

    fn openFn(ctx: *anyopaque) OpenResult {
        const self: *ReplayCable = @ptrCast(@alignCast(ctx));
        const r = if (self.inner) |*x| x else return .{ .failed = .no_device };
        return r.openSession();
    }

    fn closeFn(ctx: *anyopaque, session: SessionPtr) void {
        const self: *ReplayCable = @ptrCast(@alignCast(ctx));
        if (self.inner) |*r| r.close(session);
    }

    /// ReplayCable.Dispose: the Live is done (Cable.end), and says once how its replay went.
    fn endFn(ctx: *anyopaque) void {
        const self: *ReplayCable = @ptrCast(@alignCast(ctx));
        self.endLive(true);
    }

    /// Drops the Live's replay, first saying (when `say_how`) its first mismatch (and, lenient
    /// and recorded, what the recording written lacks) and under replayStrict the events left.
    fn endLive(self: *ReplayCable, say_how: bool) void {
        const r = if (self.inner) |*x| x else return;
        if (say_how) {
            if (r.mismatch()) |m| {
                self.say("{s}", .{m});
                if (!self.strict and self.record_dir != null) self.say("{s}", .{lacks_sends});
            }
            const left = r.remaining();
            if (self.strict and left > 0) self.say("{d} events left in {s}", .{ left, std.fs.path.basename(r.path) });
        }
        r.deinit();
        self.inner = null;
    }

    fn holdersFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!cable_mod.Holders {
        _ = ctx;
        _ = arena;
        return .none;
    }

    fn healthFn(ctx: *anyopaque, arena: Allocator) Allocator.Error!Value {
        const self: *ReplayCable = @ptrCast(@alignCast(ctx));
        var o: std.json.ObjectMap = .empty;
        try o.put(arena, "state", .{ .string = "replay" });
        try o.put(arena, "port", .{ .string = try arena.dupe(u8, self.source) });
        try o.put(arena, "latency", .null);
        try o.put(arena, "holders", .{ .array = .init(arena) });
        return .{ .object = o };
    }

    /// One `ediabasd: recording:` line on stderr, written at once.
    fn say(self: *ReplayCable, comptime fmt: []const u8, args: anytype) void {
        self.err.print("ediabasd: recording: " ++ fmt ++ "\n", args) catch {};
        self.err.flush() catch {};
    }
};

/// Ordinal order, as Array.Sort with StringComparer.Ordinal (bytes of UTF-8 sort as UTF-16
/// units do for the names a recording folder holds).
fn nameOrder(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.lessThan(u8, a, b);
}

/// A recording this build may load: a regular file, not a link, of at most the bound.
fn check(io: std.Io, path: []const u8) error{ NoSource, TooLarge }!void {
    const stat = std.Io.Dir.cwd().statFile(io, path, .{ .follow_symlinks = false }) catch return error.NoSource;
    if (stat.kind != .file) return error.NoSource;
    if (stat.size > max_recording_bytes) return error.TooLarge;
}

/// The value of the dev key `name`, or null.
fn devValue(cfg: config.Config, name: []const u8) ?Value {
    for (cfg.dev_values) |d| if (std.mem.eql(u8, d.name, name)) return d.value;
    return null;
}

/// Program.MakeHost and ReplaySource.FromConfig: the state folder checked again (as the loaded
/// config names it), the two keys, the source and recordDir; the cable, or null after the
/// config error is written to `err`. A cli.CableFn. The cable lives as long as the process.
/// `noinline`: a needle of the installed executable's symbol check (src/main.zig), found by name
/// in the dev build by src/dev/replay_main.zig's test, ReleaseSafe included.
pub noinline fn fromConfig(io: std.Io, gpa: Allocator, arena: Allocator, cfg: config.Config, err: *std.Io.Writer) anyerror!?cable_mod.Cable {
    if (!try ownStateDir(io, arena, cfg.state_dir, &.{homeOf(null)})) return refuse(err, state_required);
    if (!try claimStateDir(io, arena, cfg.state_dir)) return refuse(err, state_not_own);
    const source = switch (devValue(cfg, "replay") orelse return refuse(err, replay_required)) {
        .string => |s| if (s.len == 0) return refuse(err, replay_required) else s,
        else => return refuse(err, replay_required),
    };
    const strict = if (devValue(cfg, "replayStrict")) |v| switch (v) {
        .bool => |b| b,
        else => return refuse(err, strict_not_boolean),
    } else false;
    const rc = try arena.create(ReplayCable);
    rc.* = ReplayCable.init(io, gpa, source, strict, cfg.record_dir, err) catch |e| switch (e) {
        error.OutOfMemory => return error.OutOfMemory,
        error.NoSource => return refuse(err, replay_required),
        error.TooLarge => return refuse(err, too_large),
    };
    if (cfg.record_dir) |r| {
        const rec = try realPath(io, arena, r);
        const inside_ecu = isInside(try realPath(io, arena, cfg.ecu_path), rec);
        const inside_source = rc.file == null and isInside(try realPath(io, arena, source), rec);
        if (inside_ecu or inside_source) {
            rc.deinit();
            return refuse(err, record_inside);
        }
    }
    return rc.cable();
}

fn refuse(err: *std.Io.Writer, message: []const u8) !?cable_mod.Cable {
    try err.print("ediabasd: {s}\n", .{message});
    try err.flush();
    return null;
}

// ---- the state folder (rulings P5-F1, P5-R10) ----------------------------------------------

/// The home folder of this process's user from the user database, or `env_home`: the default
/// state folder is looked for under both (Program.OwnStateFolder asks HOME and UserProfile).
pub fn homeOf(env_home: ?[]const u8) ?[]const u8 {
    if (std.c.getpwuid(std.c.getuid())) |pw| if (pw.dir) |d| return std.mem.span(d);
    return env_home;
}

/// Program.CheckState, a cli.StateCheckFn: the state folder the config resolved to, whichever
/// source gave it, is not the default one under HOME (the environment's, the user database's),
/// and is this build's own (claimed when empty or absent). The message to refuse with, or null.
pub fn stateRefusal(io: std.Io, arena: Allocator, cfg: config.Config, env: config.Env) anyerror!?[]const u8 {
    if (!try ownStateDir(io, arena, cfg.state_dir, &.{ env.home, homeOf(null) })) return state_required;
    if (!try claimStateDir(io, arena, cfg.state_dir)) return state_not_own;
    return null;
}

/// Program.OwnStateDir: an absolute path that is not `<home>/.local/state/bimmer-bridge` for
/// any absolute home given, compared by real path (links that exist resolved) without regard
/// to ASCII case.
fn ownStateDir(io: std.Io, arena: Allocator, state_dir: []const u8, homes: []const ?[]const u8) !bool {
    if (state_dir.len == 0 or !std.fs.path.isAbsolutePosix(state_dir)) return false;
    const state = try realPath(io, arena, state_dir);
    for (homes) |h| {
        const home = h orelse continue;
        if (home.len == 0 or !std.fs.path.isAbsolutePosix(home)) continue;
        const default = try realPath(io, arena, try std.fs.path.join(arena, &.{ home, ".local", "state", config.app_dir }));
        if (std.ascii.eqlIgnoreCase(state, default)) return false;
    }
    return true;
}

/// Program.ClaimStateDir: whether `state_dir` is a replay build's own. Absent or empty: it is
/// made, the marker written, and it is. Holding the marker (a regular file, not a link): it is.
/// A marker that is a link or anything but a regular file, or anything else in the folder
/// without the marker: it is not, and nothing is made or changed. Anything that cannot be read
/// or written: it is not; a folder this call made is removed again when the marker cannot be
/// written.
pub fn claimStateDir(io: std.Io, arena: Allocator, state_dir: []const u8) !bool {
    const cwd = std.Io.Dir.cwd();
    var made = false;
    if (cwd.statFile(io, state_dir, .{})) |st| {
        if (st.kind != .directory) return false;
        var dir = cwd.openDir(io, state_dir, .{ .iterate = true }) catch return false;
        defer dir.close(io);
        if (dir.statFile(io, marker, .{ .follow_symlinks = false })) |m| {
            return m.kind == .file;
        } else |e| switch (e) {
            error.FileNotFound => {},
            else => return false,
        }
        var it = dir.iterate();
        if (it.next(io) catch return false) |_| return false;
    } else |e| switch (e) {
        error.FileNotFound => {
            // A link to nothing is not absent: it is not a folder this build may make.
            if (cwd.statFile(io, state_dir, .{ .follow_symlinks = false })) |_| return false else |_| {}
            cwd.createDirPath(io, state_dir) catch return false;
            made = true;
        },
        else => return false,
    }
    const marker_path = try std.fs.path.join(arena, &.{ state_dir, marker });
    cwd.writeFile(io, .{ .sub_path = marker_path, .data = "this state folder belongs to an ediabasd replay build\n", .flags = .{ .exclusive = true } }) catch {
        if (made) cwd.deleteDir(io, state_dir) catch {};
        return false;
    };
    return true;
}

/// The absolute path with the part that exists resolved (links followed) and the rest as
/// written: Program.RealPath.
fn realPath(io: std.Io, arena: Allocator, path: []const u8) ![]const u8 {
    const abs = if (std.fs.path.isAbsolutePosix(path)) path else try std.fs.path.join(arena, &.{ try std.Io.Dir.cwd().realPathFileAlloc(io, ".", arena), path });
    const resolved = try std.fs.path.resolvePosix(arena, &.{abs});
    if (std.Io.Dir.cwd().realPathFileAlloc(io, resolved, arena)) |r| return r else |_| {}
    const parent = std.fs.path.dirnamePosix(resolved) orelse return resolved;
    if (std.mem.eql(u8, parent, resolved)) return resolved;
    return std.fs.path.join(arena, &.{ try realPath(io, arena, parent), std.fs.path.basenamePosix(resolved) });
}

/// Whether the real path `path` is the folder `dir` or inside it, without ASCII case (a Mac's
/// file system).
fn isInside(dir: []const u8, path: []const u8) bool {
    const d = std.mem.trimEnd(u8, dir, "/");
    if (path.len < d.len or !std.ascii.eqlIgnoreCase(path[0..d.len], d)) return false;
    return path.len == d.len or path[d.len] == '/';
}

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;

test "isInside: the folder itself and what is under it, not a sibling whose name starts the same" {
    try testing.expect(isInside("/a/b", "/a/b"));
    try testing.expect(isInside("/a/b", "/a/b/c"));
    try testing.expect(isInside("/a/b/", "/a/b/c"));
    try testing.expect(isInside("/A/b", "/a/B/c"));
    try testing.expect(!isInside("/a/b", "/a/bc"));
    try testing.expect(!isInside("/a/b", "/a"));
    try testing.expect(isInside("/", "/x"));
}

test "each Live looks again: a recording that is a link now fails that Live's open as no device, and says so" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "r.jsonl", .data = "" });
    try tmp.dir.writeFile(testing.io, .{ .sub_path = "other.jsonl", .data = "" });
    const path = try tmp.dir.realPathFileAlloc(testing.io, "r.jsonl", a);
    var log: std.Io.Writer.Allocating = .init(a);
    var rc = try ReplayCable.init(testing.io, testing.allocator, path, false, null, &log.writer);
    defer rc.deinit();
    const c = rc.cable();
    try tmp.dir.deleteFile(testing.io, "r.jsonl");
    try tmp.dir.symLink(testing.io, "other.jsonl", "r.jsonl", .{});
    c.nextFn.?(c.ctx);
    const got = c.opener.openFn(c.opener.ctx);
    try testing.expect(got == .failed and got.failed == .no_device);
    try testing.expectEqualStrings(try std.fmt.allocPrint(a, "ediabasd: recording: {s} is not a regular file now; this open fails as no device\n", .{path}), log.written());
}
