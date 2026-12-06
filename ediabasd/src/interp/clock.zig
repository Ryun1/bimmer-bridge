//! The clock seam: what upstream reads from DateTime.Now and does with Thread.Sleep, and a
//! monotonic millisecond count. Every handler reaches time through a Clock, never std.Io itself:
//! System is the machine's clock, Fixed a set one for tests, so no test depends on the machine's
//! time zone or waits.
//!
//! DateTime.Now is local wall time. System reads the UTC time through std.Io and the local offset
//! at that instant from the C library (localtime_r's tm_gmtoff); a machine with no time-zone
//! database (a bare container) is UTC there, as .NET is. The calendar arithmetic is done here, on
//! the proleptic Gregorian calendar .NET's DateTime uses.

const std = @import("std");
const builtin = @import("builtin");

/// DateTime.Now: local wall time. ticks_ms is DateTime.Now.Ticks / 10000 (milliseconds since
/// 0001-01-01, local).
pub const Local = struct { year: u16, month: u8, day: u8, hour: u8, minute: u8, second: u8, ticks_ms: u64 };

pub const Clock = struct {
    ctx: *anyopaque,
    nowFn: *const fn (ctx: *anyopaque) Local,
    sleepFn: *const fn (ctx: *anyopaque, ms: u64) void,
    monotonicMsFn: *const fn (ctx: *anyopaque) u64,
    /// The Io a job on this clock is cancelled through: System's own, null for Fixed. The run
    /// loop checks it before each instruction (run.Options.io), so a cancel that System's sleep
    /// re-arms (Io.recancel) is always seen: the clock that re-arms it names the Io checked.
    io: ?std.Io = null,

    pub fn now(self: Clock) Local {
        return self.nowFn(self.ctx);
    }

    /// Thread.Sleep(ms). The caller bounds `ms` (max_wait_ms). An std.Io cancel request ends
    /// System's sleep early and stays pending for the next cancelation point.
    pub fn sleep(self: Clock, ms: u64) void {
        self.sleepFn(self.ctx, ms);
    }

    pub fn monotonicMs(self: Clock) u64 {
        return self.monotonicMsFn(self.ctx);
    }
};

/// The longest a single wait or waitex may sleep, a bound upstream lacks (README D21): EdiabasLib
/// sleeps up to int.MaxValue ms, and for ever on -1. 60 s is the most a job is ever given
/// (config.zig's limit on maxJobTimeoutSeconds), so a longer wait could only outlast its job.
pub const max_wait_ms = 60_000;

/// DateTime.UnixEpoch.Ticks / 10000: milliseconds from 0001-01-01 to 1970-01-01.
pub const unix_epoch_ms: u64 = 62_135_596_800_000;
/// DateTime.MaxValue.Ticks / 10000: 9999-12-31 23:59:59.999.
pub const max_ticks_ms: u64 = 315_537_897_599_999;

const ms_per_day = 86_400_000;
/// Days from 0001-01-01 to 1970-01-01.
const unix_epoch_days = 719_162;

/// The machine's clock: wall time and sleep through std.Io, the local offset from the C library.
pub const System = struct {
    io: std.Io,

    pub fn clock(self: *System) Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = monotonicMs, .io = self.io };
    }

    fn now(ctx: *anyopaque) Local {
        const self: *System = @ptrCast(@alignCast(ctx));
        const unix_ms = std.Io.Clock.real.now(self.io).toMilliseconds();
        return localAt(unix_ms, localOffset(@divFloor(unix_ms, 1000)));
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self: *System = @ptrCast(@alignCast(ctx));
        const d: std.Io.Duration = .fromMilliseconds(std.math.cast(i64, ms) orelse std.math.maxInt(i64));
        // A cancel request (std.Io's, delivered once, at the next cancelation point) ends the
        // sleep early. Thread.Sleep's port has no error to return it with, so it is re-armed
        // (Io.recancel), never swallowed: the job's next cancelation point returns
        // error.Canceled (R-clockhost). Thread.Sleep itself is never cut short by EdiabasLib's
        // abort, which is checked between instructions.
        self.io.sleep(d, .awake) catch self.io.recancel();
    }

    fn monotonicMs(ctx: *anyopaque) u64 {
        const self: *System = @ptrCast(@alignCast(ctx));
        return std.math.cast(u64, std.Io.Clock.awake.now(self.io).toMilliseconds()) orelse 0;
    }
};

/// The C library's struct tm, as glibc, musl and macOS lay it out (tm_gmtoff and tm_zone after
/// the nine ints).
const Tm = extern struct {
    sec: c_int,
    min: c_int,
    hour: c_int,
    mday: c_int,
    mon: c_int,
    year: c_int,
    wday: c_int,
    yday: c_int,
    isdst: c_int,
    gmtoff: c_long,
    zone: ?[*:0]const u8,
};
extern "c" fn tzset() void;
extern "c" fn localtime_r(t: *const std.c.time_t, out: *Tm) ?*Tm;

/// Seconds east of UTC in the machine's local zone at `unix_s`: TimeZoneInfo.Local's offset
/// there. 0 when the C library cannot say. tzset runs at each call, so a change of zone is seen
/// at the next date, time or ticks; .NET caches TimeZoneInfo.Local until ClearCachedData.
fn localOffset(unix_s: i64) i64 {
    if (!builtin.link_libc) @compileError("clock.System needs the C library for the local time zone");
    const t = std.math.cast(std.c.time_t, unix_s) orelse return 0;
    tzset();
    var tm: Tm = undefined;
    if (localtime_r(&t, &tm) == null) return 0;
    return tm.gmtoff;
}

/// For tests: a set time, sleeps recorded and added to the monotonic clock, nothing waited.
/// `slept` grows in `gpa`; deinit frees it.
pub const Fixed = struct {
    gpa: std.mem.Allocator,
    local: Local,
    mono_ms: u64 = 0,
    slept: std.ArrayList(u64) = .empty,

    pub fn clock(self: *Fixed) Clock {
        return .{ .ctx = self, .nowFn = now, .sleepFn = sleep, .monotonicMsFn = monotonicMs };
    }

    pub fn deinit(self: *Fixed) void {
        self.slept.deinit(self.gpa);
    }

    fn now(ctx: *anyopaque) Local {
        const self: *Fixed = @ptrCast(@alignCast(ctx));
        return self.local;
    }

    fn sleep(ctx: *anyopaque, ms: u64) void {
        const self: *Fixed = @ptrCast(@alignCast(ctx));
        self.slept.append(self.gpa, ms) catch @panic("clock.Fixed: out of memory recording a sleep");
        self.mono_ms +|= ms;
    }

    fn monotonicMs(ctx: *anyopaque) u64 {
        const self: *Fixed = @ptrCast(@alignCast(ctx));
        return self.mono_ms;
    }
};

/// The local wall time `unix_ms` milliseconds after 1970-01-01 UTC, `offset_s` seconds east of
/// UTC. Outside DateTime's range (0001-01-01 to 9999-12-31) it is held at that range's ends.
pub fn localAt(unix_ms: i64, offset_s: i64) Local {
    const local_ms = unix_ms +| (offset_s *| 1000);
    const ticks: u64 = std.math.cast(u64, local_ms +| @as(i64, unix_epoch_ms)) orelse 0;
    const t = @min(ticks, max_ticks_ms);
    const days: i64 = @intCast(t / ms_per_day); // at most 3,652,058
    const in_day: u32 = @intCast(t % ms_per_day);
    const c = civil(days);
    return .{
        .year = c.year,
        .month = c.month,
        .day = c.day,
        .hour = @intCast(in_day / 3_600_000),
        .minute = @intCast(in_day / 60_000 % 60),
        .second = @intCast(in_day / 1000 % 60),
        .ticks_ms = t,
    };
}

/// OpDate's five bytes (EdOperations.cs:436): day, month, year % 100, the week of the year by
/// .NET's GetWeekOfYear(FirstFourDayWeek, Monday) on the invariant calendar, the weekday with
/// Monday 1 and Sunday 7.
pub fn dateBytes(year: u16, month: u8, day: u8) [5]u8 {
    return .{ day, month, @intCast(year % 100), weekOfYear(year, month, day), dayOfWeek(year, month, day) };
}

/// Calendar.GetWeekOfYear(date, CalendarWeekRule.FirstFourDayWeek, DayOfWeek.Monday), which is
/// GetWeekOfYearFullDays(date, 1, 4): week 1 is the first week from a Monday with four days in
/// the year, and the days before it are in the previous year's last week. Unlike ISO 8601, a
/// late December day is never week 1 of the next year (2007-12-31 is week 53).
pub fn weekOfYear(year: u16, month: u8, day: u8) u8 {
    const days = daysFrom0001(year, month, day);
    const w = weekFullDays(days, year);
    return @intCast(std.math.clamp(w, 0, 255));
}

/// DayOfWeek with Sunday 7: 1 Monday to 7 Sunday. 0001-01-01 is a Monday.
pub fn dayOfWeek(year: u16, month: u8, day: u8) u8 {
    return @intCast(@mod(daysFrom0001(year, month, day), 7) + 1);
}

/// GetWeekOfYearFullDays (Calendar.cs) for firstDayOfWeek Monday (1) and fullDays 4. `days` is
/// the date's day number from 0001-01-01, `year` its year.
fn weekFullDays(days: i64, year: i64) i64 {
    const day_of_year = days - daysFrom0001(year, 1, 1); // 0-based
    const day_of_week = @mod(days + 1, 7); // .NET's DayOfWeek: Sunday 0
    const day_for_jan1 = day_of_week - @rem(day_of_year, 7);
    var offset = @mod(1 - day_for_jan1 + 14, 7);
    if (offset != 0 and offset >= 4) offset -= 7;
    const d = day_of_year - offset;
    if (d >= 0) return @divTrunc(d, 7) + 1;
    // The previous year's last day. Its day of the year is at least 364, past any offset (-3 to
    // 3), so this never recurses again. Upstream's MinSupportedDateTime branch is for a date
    // before the first week of year 1, which cannot be: 0001-01-01 is a Monday (offset 0).
    return weekFullDays(days - day_of_year - 1, year - 1);
}

/// Days from 0001-01-01 to the date (H. Hinnant's days_from_civil, moved to year 1). Any input
/// is arithmetic only; a date that is not one gives a number, never a crash.
fn daysFrom0001(year: i64, month: i64, day: i64) i64 {
    const y = if (month <= 2) year - 1 else year;
    const era = @divFloor(y, 400);
    const yoe = y - era * 400;
    const mp = @mod(month + 9, 12);
    const doy = @divTrunc(153 * mp + 2, 5) + day - 1;
    const doe = yoe * 365 + @divTrunc(yoe, 4) - @divTrunc(yoe, 100) + doy;
    return era * 146_097 + doe - 719_468 + unix_epoch_days;
}

/// The date `days` days after 0001-01-01, for 0 to 3,652,058 (9999-12-31) (civil_from_days).
fn civil(days: i64) struct { year: u16, month: u8, day: u8 } {
    const z = days - unix_epoch_days + 719_468;
    const era = @divFloor(z, 146_097);
    const doe = z - era * 146_097;
    const yoe = @divTrunc(doe - @divTrunc(doe, 1460) + @divTrunc(doe, 36_524) - @divTrunc(doe, 146_096), 365);
    const doy = doe - (365 * yoe + @divTrunc(yoe, 4) - @divTrunc(yoe, 100));
    const mp = @divTrunc(5 * doy + 2, 153);
    const d = doy - @divTrunc(153 * mp + 2, 5) + 1;
    const m = if (mp < 10) mp + 3 else mp - 9;
    const y = yoe + era * 400 + @intFromBool(m <= 2);
    return .{ .year = @intCast(y), .month = @intCast(m), .day = @intCast(d) };
}

// Tests.

const testing = std.testing;

/// A JSON string, strictly: a string token only (std.json also fills a []const u8 from an
/// array of integers).
const Str = struct {
    s: []const u8,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Str {
        if (try source.peekNextTokenType() != .string) return error.UnexpectedToken;
        return .{ .s = try std.json.innerParse([]const u8, arena, source, options) };
    }
};

test "dateBytes: every case of numeric-cases.json's date section" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const g = try std.json.parseFromSliceLeaky(struct { date: []const struct { date: Str, bytes: Str } }, arena.allocator(), @embedFile("numeric_cases"), .{ .ignore_unknown_fields = true });
    try testing.expectEqual(9, g.date.len);
    for (g.date) |c| {
        errdefer std.debug.print("date {s}\n", .{c.date.s});
        const d = c.date.s;
        if (d.len != 10) return error.TestUnexpectedResult;
        const b = dateBytes(try std.fmt.parseInt(u16, d[0..4], 10), try std.fmt.parseInt(u8, d[5..7], 10), try std.fmt.parseInt(u8, d[8..10], 10));
        var want: [5]u8 = undefined;
        _ = try std.fmt.hexToBytes(&want, c.bytes.s);
        try testing.expectEqualSlices(u8, &want, &b);
    }
}

test "weekOfYear: 2007-12-31 is the week .NET's GetWeekOfYear gives, not ISO 8601's week 1" {
    // The golden case 1F0C073501: week $35. Measured on dotnet 10 as well: 0001-01-01 is week 1,
    // 9999-12-31 week 52, 2027-01-01 (a Friday, ISO week 53 of 2026) week 53.
    try testing.expectEqual(53, weekOfYear(2007, 12, 31));
    try testing.expectEqual(1, weekOfYear(1, 1, 1));
    try testing.expectEqual(52, weekOfYear(9999, 12, 31));
    try testing.expectEqual(53, weekOfYear(2027, 1, 1));
    try testing.expectEqual(53, weekOfYear(2021, 1, 1));
    try testing.expectEqual(1, dayOfWeek(2007, 12, 31));
    try testing.expectEqual(7, dayOfWeek(2021, 1, 3));
    try testing.expectEqual(1, dayOfWeek(1, 1, 1));
}

test "localAt: the local fields and DateTime.Now.Ticks / 10000 for a UTC instant and an offset" {
    // DateTime.UnixEpoch.Ticks / 10000, measured on dotnet 10.
    try testing.expectEqual(62_135_596_800_000, unix_epoch_ms);
    try testing.expectEqual(Local{ .year = 1970, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 62_135_596_800_000 }, localAt(0, 0));
    // 2007-12-31T23:30:00.250Z is 1199143800250 ms; an hour east of UTC it is 2008-01-01 00:30.
    try testing.expectEqual(Local{ .year = 2008, .month = 1, .day = 1, .hour = 0, .minute = 30, .second = 0, .ticks_ms = 62_135_596_800_000 + 1_199_143_800_250 + 3_600_000 }, localAt(1_199_143_800_250, 3600));
    // Five hours west: still 2007-12-31, 18:30.
    const west = localAt(1_199_143_800_250, -5 * 3600);
    try testing.expectEqual(Local{ .year = 2007, .month = 12, .day = 31, .hour = 18, .minute = 30, .second = 0, .ticks_ms = 62_135_596_800_000 + 1_199_143_800_250 - 18_000_000 }, west);
    // A leap day.
    try testing.expectEqual(Local{ .year = 2024, .month = 2, .day = 29, .hour = 12, .minute = 34, .second = 56, .ticks_ms = 62_135_596_800_000 + 1_709_210_096_000 }, localAt(1_709_210_096_000, 0));
    // Outside DateTime's range: held at its ends, never a crash.
    try testing.expectEqual(Local{ .year = 1, .month = 1, .day = 1, .hour = 0, .minute = 0, .second = 0, .ticks_ms = 0 }, localAt(std.math.minInt(i64), std.math.minInt(i64)));
    try testing.expectEqual(Local{ .year = 9999, .month = 12, .day = 31, .hour = 23, .minute = 59, .second = 59, .ticks_ms = max_ticks_ms }, localAt(std.math.maxInt(i64), std.math.maxInt(i64)));
}

test "Fixed: the set time, sleeps recorded and added to the monotonic clock" {
    var f: Fixed = .{ .gpa = testing.allocator, .local = localAt(0, 0), .mono_ms = 5 };
    defer f.deinit();
    const c = f.clock();
    try testing.expectEqual(1970, c.now().year);
    c.sleep(2000);
    c.sleep(0);
    try testing.expectEqualSlices(u64, &.{ 2000, 0 }, f.slept.items);
    try testing.expectEqual(2005, c.monotonicMs());
}

test "System: now is local time in any zone, its ticks agree with its fields, and nothing waits" {
    // The machine's zone is not known here (CI's container may have none, a Mac any): the local
    // time is within 14 hours of UTC either way, and its fields are its ticks'.
    var s: System = .{ .io = testing.io };
    const c = s.clock();
    const utc_ms = std.Io.Clock.real.now(testing.io).toMilliseconds();
    const now = c.now();
    const local_ms: i64 = @as(i64, @intCast(now.ticks_ms)) - @as(i64, unix_epoch_ms);
    try testing.expect(@abs(local_ms - utc_ms) <= 15 * 3_600_000);
    const again = localAt(local_ms, 0);
    try testing.expectEqual(now, again);
    const m1 = c.monotonicMs();
    c.sleep(0);
    try testing.expect(c.monotonicMs() >= m1);
}

/// A task that waits through System's sleep, as a wait opcode does, then reaches the next
/// cancelation point, as the run loop's next check would.
fn waitThenCheck(io: std.Io) std.Io.Cancelable!void {
    var s: System = .{ .io = io };
    s.clock().sleep(max_wait_ms);
    return io.checkCancel();
}

test "System: a cancel that arrives during a wait is not lost: the next cancelation point sees it" {
    // std.Io delivers a cancel request once, at the next cancelation point: the sleep. The seam
    // cannot return it (Thread.Sleep's port has no such error), so it re-arms it (Io.recancel)
    // and the job's next cancelation point returns error.Canceled. The cancel may arrive before
    // the sleep starts or during it; either way the sleep ends at once and nothing waits 60 s
    // (unless the request were lost, when the test would wait and then fail).
    var f = try testing.io.concurrent(waitThenCheck, .{testing.io});
    try testing.expectError(error.Canceled, f.cancel(testing.io));
}

extern "c" fn setenv(name: [*:0]const u8, value: [*:0]const u8, overwrite: c_int) c_int;
extern "c" fn unsetenv(name: [*:0]const u8) c_int;

test "localOffset: tm_gmtoff is read from the C library's struct tm, east, west and off the hour" {
    // POSIX TZ strings, which glibc, musl and macOS parse themselves with no zone database (CI's
    // container has none). The sign is POSIX's: "XYZ-14" is 14 hours east. The test binary runs
    // its tests one after another on one thread, and TZ is put back (and tzset run) before the
    // test returns, so no other test sees the zone.
    const saved: ?[]u8 = if (std.c.getenv("TZ")) |v| try testing.allocator.dupe(u8, std.mem.span(v)) else null;
    defer {
        if (saved) |v| {
            const z = testing.allocator.dupeZ(u8, v) catch @panic("out of memory restoring TZ");
            defer testing.allocator.free(z);
            _ = setenv("TZ", z, 1);
            testing.allocator.free(v);
        } else _ = unsetenv("TZ");
        tzset();
    }
    const cases = [_]struct { tz: [:0]const u8, offset: i64 }{
        .{ .tz = "XYZ-14", .offset = 14 * 3600 },
        .{ .tz = "ABC+11", .offset = -11 * 3600 },
        .{ .tz = "IST-5:30", .offset = 5 * 3600 + 30 * 60 },
        .{ .tz = "NST+3:30", .offset = -(3 * 3600 + 30 * 60) },
        .{ .tz = "UTC0", .offset = 0 },
    };
    const unix_s: i64 = 1_199_143_800; // 2007-12-31T23:30:00Z
    for (cases) |c| {
        errdefer std.debug.print("TZ={s}\n", .{c.tz});
        try testing.expectEqual(0, setenv("TZ", c.tz, 1));
        try testing.expectEqual(c.offset, localOffset(unix_s));
    }
    // Through System: 14 hours east, the local ticks are UTC's plus 14 hours.
    try testing.expectEqual(0, setenv("TZ", "XYZ-14", 1));
    var s: System = .{ .io = testing.io };
    const utc_ms = std.Io.Clock.real.now(testing.io).toMilliseconds();
    const local_ms: i64 = @as(i64, @intCast(s.clock().now().ticks_ms)) - @as(i64, unix_epoch_ms);
    try testing.expect(@abs(local_ms - utc_ms - 14 * 3_600_000) < 60_000);
}
