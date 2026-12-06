//! One log, written from several threads (ruling P5-R20 c): the latch's warnings (the job's
//! worker or the request thread), the variant cache's (the worker), the job service's and the
//! front's (the request thread). Each writer is a `View` with its own buffer; a View hands
//! whole buffers to the log under one lock and flushes it there, so lines never interleave and
//! the log's own buffer is never written from two threads at once. A View belongs to one thread
//! at a time (the latch's is used under the latch's own lock).

const std = @import("std");

pub const SharedLog = struct {
    io: std.Io,
    mutex: std.Io.Mutex = .init,
    /// The log itself: written and flushed only under `mutex`.
    sink: *std.Io.Writer,

    pub fn init(io: std.Io, sink: *std.Io.Writer) SharedLog {
        return .{ .io = io, .sink = sink };
    }

    /// A writer for one user of the log; `buffer` holds its lines until a flush (a line longer
    /// than the buffer goes in pieces, under one lock each).
    pub fn view(self: *SharedLog, buffer: []u8) View {
        return .{ .log = self, .writer = .{ .vtable = &View.vtable, .buffer = buffer } };
    }
};

pub const View = struct {
    log: *SharedLog,
    writer: std.Io.Writer,

    const vtable: std.Io.Writer.VTable = .{ .drain = drain, .flush = flush };

    fn drain(w: *std.Io.Writer, data: []const []const u8, splat: usize) std.Io.Writer.Error!usize {
        const self: *View = @alignCast(@fieldParentPtr("writer", w));
        const log = self.log;
        log.mutex.lockUncancelable(log.io);
        defer log.mutex.unlock(log.io);
        try log.sink.writeAll(w.buffered());
        w.end = 0;
        var n: usize = 0;
        for (data[0 .. data.len - 1]) |d| {
            try log.sink.writeAll(d);
            n += d.len;
        }
        const last = data[data.len - 1];
        for (0..splat) |_| try log.sink.writeAll(last);
        try log.sink.flush();
        return n + last.len * splat;
    }

    fn flush(w: *std.Io.Writer) std.Io.Writer.Error!void {
        const self: *View = @alignCast(@fieldParentPtr("writer", w));
        const log = self.log;
        log.mutex.lockUncancelable(log.io);
        defer log.mutex.unlock(log.io);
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
    var log: SharedLog = .init(testing.io, &out.writer);
    var buf_a: [64]u8 = undefined;
    var buf_b: [64]u8 = undefined;
    var a = log.view(&buf_a);
    var b = log.view(&buf_b);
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
