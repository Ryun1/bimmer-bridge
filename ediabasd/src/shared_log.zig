//! One log, written from several threads (ruling P5-R20 c): the latch's warnings (the job's
//! worker or the request thread), the variant cache's (the worker), the job service's and the
//! front's (the request thread). Each writer is a `View` with its own buffer; a View hands
//! what it was given since its last flush to the log at the flush, all of it under one lock, so
//! a user that flushes after whole lines never has a line cut by another's, and the log's own
//! buffer is never written from two threads at once. A View belongs to one thread at a time
//! (the latch's is used under the latch's own lock).

const std = @import("std");

pub const SharedLog = struct {
    io: std.Io,
    /// What a View holds past its buffer until its flush.
    gpa: std.mem.Allocator,
    mutex: std.Io.Mutex = .init,
    /// The log itself: written and flushed only under `mutex`.
    sink: *std.Io.Writer,

    pub fn init(io: std.Io, gpa: std.mem.Allocator, sink: *std.Io.Writer) SharedLog {
        return .{ .io = io, .gpa = gpa, .sink = sink };
    }

    /// A writer for one user of the log. Nothing it is given reaches the log but at a flush, and
    /// then all of it under one lock: a user that flushes after whole lines never has a line cut
    /// by another's, however long the line (what does not fit `buffer` waits in `pending`).
    pub fn view(self: *SharedLog, buffer: []u8) View {
        return .{ .log = self, .writer = .{ .vtable = &View.vtable, .buffer = buffer } };
    }
};

pub const View = struct {
    log: *SharedLog,
    writer: std.Io.Writer,
    /// What came past the buffer since the last flush, in the log's gpa.
    pending: std.ArrayList(u8) = .empty,

    const vtable: std.Io.Writer.VTable = .{ .drain = drain, .flush = flush };

    pub fn deinit(self: *View) void {
        self.pending.deinit(self.log.gpa);
    }

    /// The buffer is full: keep it and the data in `pending`, handing nothing to the log. With
    /// no memory for that, the lot goes to the log at once, under the lock (a line may then be
    /// cut; nothing is lost).
    fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
        const self: *View = @alignCast(@fieldParentPtr("writer", w));
        const gpa = self.log.gpa;
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| n += d.len;
        const last = data[data.len - 1];
        const total = n + last.len * splat;
        if (self.pending.ensureUnusedCapacity(gpa, w.end + total)) |_| {
            self.pending.appendSliceAssumeCapacity(w.buffered());
            w.end = 0;
            for (data[0 .. data.len - 1]) |d| self.pending.appendSliceAssumeCapacity(d);
            for (0..splat) |_| self.pending.appendSliceAssumeCapacity(last);
            return total;
        } else |_| {}
        const log = self.log;
        log.mutex.lockUncancelable(log.io);
        defer log.mutex.unlock(log.io);
        try log.sink.writeAll(self.pending.items);
        self.pending.clearRetainingCapacity();
        try log.sink.writeAll(w.buffered());
        w.end = 0;
        for (data[0 .. data.len - 1]) |d| try log.sink.writeAll(d);
        for (0..splat) |_| try log.sink.writeAll(last);
        try log.sink.flush();
        return total;
    }

    /// Everything since the last flush, under one lock.
    fn flush(w: *std.Io.Writer) std.Io.Writer.Error!void {
        const self: *View = @alignCast(@fieldParentPtr("writer", w));
        const log = self.log;
        log.mutex.lockUncancelable(log.io);
        defer log.mutex.unlock(log.io);
        try log.sink.writeAll(self.pending.items);
        self.pending.clearRetainingCapacity();
        try log.sink.writeAll(w.buffered());
        w.end = 0;
        try log.sink.flush();
    }
};

// ---- tests -------------------------------------------------------------------------------------

const testing = std.testing;

fn writeLines(v: *View, tag: u8, count: usize) void {
    for (0..count) |i| {
        v.writer.print("{c}{c}{c}{c} line {d}\n", .{ tag, tag, tag, tag, i }) catch return;
        v.writer.flush() catch return;
    }
}

test "two threads write whole lines to one log under one lock: none interleaves" {
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    var log: SharedLog = .init(testing.io, testing.allocator, &out.writer);
    var buf_a: [64]u8 = undefined;
    var buf_b: [64]u8 = undefined;
    var a = log.view(&buf_a);
    defer a.deinit();
    var b = log.view(&buf_b);
    defer b.deinit();
    const n = 500;
    const t = try std.Thread.spawn(.{}, writeLines, .{ &a, 'a', n });
    writeLines(&b, 'b', n);
    t.join();
    var counts = [2]usize{ 0, 0 };
    var it = std.mem.splitScalar(u8, out.written(), '\n');
    while (it.next()) |line| {
        if (line.len == 0) continue;
        const tag = line[0];
        try testing.expect(tag == 'a' or tag == 'b');
        try testing.expect(std.mem.startsWith(u8, line, &[_]u8{ tag, tag, tag, tag, ' ' }));
        try testing.expectEqual(@as(usize, 1), std.mem.count(u8, line, " line "));
        counts[tag - 'a'] += 1;
    }
    try testing.expectEqual([2]usize{ n, n }, counts);
}

fn writeLongLines(v: *View, tag: u8, count: usize) void {
    for (0..count) |i| {
        // Each line is longer than the view's buffer, written in several pieces, then flushed.
        for (0..8) |_| v.writer.writeAll(&([_]u8{tag} ** 40)) catch return;
        v.writer.print(" line {d}\n", .{i}) catch return;
        v.writer.flush() catch return;
    }
}

test "two threads write lines longer than their buffers to one log: none is cut by the other's" {
    var out: std.Io.Writer.Allocating = .init(testing.allocator);
    defer out.deinit();
    var log: SharedLog = .init(testing.io, testing.allocator, &out.writer);
    var buf_a: [16]u8 = undefined;
    var buf_b: [16]u8 = undefined;
    var a = log.view(&buf_a);
    defer a.deinit();
    var b = log.view(&buf_b);
    defer b.deinit();
    const n = 300;
    const t = try std.Thread.spawn(.{}, writeLongLines, .{ &a, 'a', n });
    writeLongLines(&b, 'b', n);
    t.join();
    var counts = [2]usize{ 0, 0 };
    var it = std.mem.splitScalar(u8, out.written(), '\n');
    while (it.next()) |line| {
        if (line.len == 0) continue;
        const tag = line[0];
        try testing.expect(tag == 'a' or tag == 'b');
        try testing.expect(std.mem.startsWith(u8, line, &([_]u8{tag} ** 320 ++ [_]u8{' '})));
        try testing.expectEqual(@as(usize, 1), std.mem.count(u8, line, " line "));
        counts[tag - 'a'] += 1;
    }
    try testing.expectEqual([2]usize{ n, n }, counts);
}
