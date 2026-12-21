//! BESTDIS's listing of one SGBD: a byte-for-byte port of upstream's disassembler
//! (third_party/ediabaslib/Tools/BESTDIS/Program.cs, Main and what it calls), the text it writes
//! as <name>.b1v (or .b1g), in Windows-1252 with "\n" line ends (Environment.NewLine on the Mac
//! the reference runs on). The reference is `census listing` (reference/harness/census/Listing.cs), which runs
//! census's CheckLayout first and gives no listing for a file it refuses or BESTDIS throws on;
//! write() returns NotSgbd for exactly those files, with the reason in a Diagnostic.
//!
//! The listing is how the Zig side's reading of the file format and of the operand forms is proved
//! on real files before the interpreter runs them. BESTDIS has its own opcode and register tables
//! and its own operand printer (not EdiabasNet's GetOpText): both are ported here.
//!
//! Every string BESTDIS takes from the file is Windows-1252 decoded and then encoded back by its
//! writer, which gives the same bytes: so bytes are copied as they are, NULs inside included
//! (TrimEnd('\0') trims trailing ones only).
//!
//! Where this differs from BESTDIS: BESTDIS reads with FileStream.Read and ignores short reads,
//! so past the end of the file it lists from zeroed or stale buffers (still XORed). Here every
//! read that would come up short is NotSgbd: such a file gets an error line where census gives a
//! hash. census's CheckLayout keeps the header's pointers and the job table inside the file, so
//! this can happen only inside a section (a job's code, a table, the version info).

const std = @import("std");
const sgbd = @import("../sgbd.zig");
const operand = @import("../interp/operand.zig");
const Allocator = std.mem.Allocator;
const Mode = operand.Mode;

/// Why write() refused a file.
pub const Diagnostic = struct { message: []const u8 = "" };
pub const Error = std.Io.Writer.Error || error{ NotSgbd, OutOfMemory };

/// The golden hashes and lengths of upstream's five test SGBDs' listings (policy/cases/golden).
pub const golden_json = @embedFile("bestdis_listings");

/// BESTDIS's listing of one SGBD (third_party/ediabaslib/Tools/BESTDIS/Program.cs, Main and what it calls), byte for byte as it writes its .b1v or .b1g file.
pub fn write(w: *std.Io.Writer, arena: Allocator, data: []const u8) (std.Io.Writer.Error || error{ NotSgbd, OutOfMemory })!void {
    var diag: Diagnostic = .{};
    return writeDiagnosed(w, arena, data, &diag);
}

/// write(), with the reason for NotSgbd in `diag`. On an error, `w` may hold part of a listing.
pub fn writeDiagnosed(w: *std.Io.Writer, arena: Allocator, data: []const u8, diag: *Diagnostic) Error!void {
    try checkLayout(arena, data, diag);
    var l: Lister = .{ .w = w, .arena = arena, .fs = .{ .data = data, .arena = arena, .diag = diag } };
    // Main, Program.cs:392-415: the 0x9C-byte header (whole: checkLayout saw to it), then each part.
    const header = data[0..0x9C];
    try l.dumpInfo(header);
    try l.dumpDescription(header);
    try l.dumpUses(header);
    try l.dumpSsize(header);
    try l.dumpTables(header);
    try l.dumpJobs(header);
}

fn fail(arena: Allocator, diag: *Diagnostic, comptime fmt: []const u8, args: anytype) error{ NotSgbd, OutOfMemory } {
    diag.message = try std.fmt.allocPrint(arena, fmt, args);
    return error.NotSgbd;
}

fn int32(bytes: []const u8, at: usize) i32 {
    return std.mem.readInt(i32, bytes[at..][0..4], .little);
}

fn int16(bytes: []const u8, at: usize) i16 {
    return std.mem.readInt(i16, bytes[at..][0..2], .little);
}

/// census's CheckLayout (reference/harness/census/Listing.cs), run before BESTDIS: the header is whole, every
/// section pointer (0x78 to 0x98) is -1 or inside the file, and the job table fits.
fn checkLayout(arena: Allocator, b: []const u8, diag: *Diagnostic) error{ NotSgbd, OutOfMemory }!void {
    const header = 0x9C;
    if (b.len < header) return fail(arena, diag, "truncated: {d} bytes, shorter than the 0x9C byte header", .{b.len});
    var at: usize = 0x78;
    while (at < header) : (at += 4) {
        const ptr = int32(b, at);
        if (ptr != -1 and (ptr < 0 or ptr >= b.len))
            return fail(arena, diag, "truncated or corrupt: pointer at 0x{X:0>2} is 0x{X}, file is 0x{X} bytes", .{ at, @as(u32, @bitCast(ptr)), b.len });
    }
    const job_list = int32(b, 0x88);
    if (job_list == -1 or @as(i64, job_list) + 4 > b.len) return fail(arena, diag, "corrupt: no job table", .{});
    const count = int32(b, @intCast(job_list));
    const jobs_end = @as(i64, job_list) + 4 + @as(i64, count) * 0x44;
    if (count < 0 or jobs_end > b.len)
        return fail(arena, diag, "truncated or corrupt: job table ends at 0x{X}, file is 0x{X} bytes", .{ jobs_end, b.len });
}

/// BESTDIS's FileStream: a position, Seek and Read. A seek to a negative offset throws in .NET
/// (IOException); a seek past the end does not, but the read after it comes up short, which is
/// NotSgbd here (see the file comment).
const Stream = struct {
    data: []const u8,
    pos: u64 = 0,
    arena: Allocator,
    diag: *Diagnostic,

    fn seek(s: *Stream, to: i64, comptime what: []const u8) error{ NotSgbd, OutOfMemory }!void {
        if (to < 0) return fail(s.arena, s.diag, "seek to {d} for " ++ what ++ " (BESTDIS throws IOException)", .{to});
        s.pos = @intCast(to);
    }

    /// FileStream.Read of out.len bytes, which must not come up short.
    fn readPlain(s: *Stream, out: []u8, comptime what: []const u8) error{ NotSgbd, OutOfMemory }!void {
        if (s.pos > s.data.len or s.data.len - s.pos < out.len)
            return fail(s.arena, s.diag, "{s} at 0x{X} runs past the end of the file (0x{X} bytes): BESTDIS would read a short buffer", .{ what, s.pos, s.data.len });
        const i: usize = @intCast(s.pos);
        @memcpy(out, s.data[i..][0..out.len]);
        s.pos += out.len;
    }

    /// readAndDecryptBytes (Program.cs:830): read, then every byte XOR 0xF7.
    fn readDecrypted(s: *Stream, out: []u8, comptime what: []const u8) error{ NotSgbd, OutOfMemory }!void {
        try s.readPlain(out, what);
        for (out) |*b| b.* ^= sgbd.xor;
    }

    /// readInt32 (Program.cs:837): plain, not XORed.
    fn readInt32(s: *Stream, comptime what: []const u8) error{ NotSgbd, OutOfMemory }!i32 {
        var buf: [4]u8 = undefined;
        try s.readPlain(&buf, what);
        return std.mem.readInt(i32, &buf, .little);
    }

    fn position(s: *const Stream) error{ NotSgbd, OutOfMemory }!i32 {
        return std.math.cast(i32, s.pos) orelse fail(s.arena, s.diag, "position 0x{X} past 2 GiB", .{s.pos});
    }
};

/// `bytes` with trailing NULs trimmed: Encoding.GetString(...).TrimEnd('\0').
fn trimNul(bytes: []const u8) []const u8 {
    return std.mem.trimEnd(u8, bytes, "\x00");
}

const Lister = struct {
    w: *std.Io.Writer,
    arena: Allocator,
    fs: Stream,
    /// comments (Program.cs:360): the description's lines by the job they follow ("" for the
    /// lines before the first JOBNAME:), as BESTDIS's Dictionary<string, List<string>>.
    comments: std.StringHashMapUnmanaged(std.ArrayList([]const u8)) = .empty,
    /// The last Imm32 operand read: arg0's, read before arg1, is a jump's displacement.
    last_imm32: i32 = 0,

    /// dumpInfo, Program.cs:527: the 0x6C bytes at 0x94 (seeked unchecked: -1 throws).
    fn dumpInfo(l: *Lister, header: []const u8) Error!void {
        try l.fs.seek(int32(header, 0x94), "the version info at 0x94");
        var info: [0x6C]u8 = undefined;
        try l.fs.readDecrypted(&info, "the version info");
        const w = l.w;
        try w.print(";BIP Version: {X:0>2}.{X:0>2}.{X:0>2}\n", .{ info[2], info[1], info[0] });
        try w.print(";Revision Number: {d}.{d}\n", .{ int16(&info, 0x06), int16(&info, 0x04) });
        // The date as the file holds it, text: BESTDIS formats no clock value.
        try w.print(";Last Changed: {s}\n", .{trimNul(info[0x48..][0..0x24])});
        try w.print(";By: {s}\n", .{trimNul(info[0x08..][0..0x40])});
        try w.print(";Package Version: {X:0>8}\n", .{@as(u32, @bitCast(int32(&info, 0x68)))});
        try w.writeByte('\n');
    }

    /// dumpDescription, Program.cs:781: the description's lines into `comments`, and those
    /// before the first JOBNAME: printed. Absent (no output) when 0x90 is -1.
    fn dumpDescription(l: *Lister, header: []const u8) Error!void {
        const start = int32(header, 0x90);
        if (start == -1) return;
        try l.fs.seek(start, "the description at 0x90");

        var list: std.ArrayList([]const u8) = .empty;
        var previous: []const u8 = "";
        const num_bytes = try l.fs.readInt32("the description's length");
        var record: [1100]u8 = undefined;
        var off: usize = 0;
        var i: i32 = 0;
        while (i < num_bytes) : (i += 1) {
            try l.fs.readDecrypted(record[off..][0..1], "the description");
            off += 1;
            // A line longer than 1097 bytes is cut there, as if a \n followed (Program.cs:800).
            if (off >= 1098) {
                record[off] = 10;
                off += 1;
            }
            if (record[off - 1] == 10) {
                const comment = try l.arena.dupe(u8, record[0 .. off - 1]);
                // String.StartsWith(string) is culture-sensitive in .NET; for this ASCII prefix
                // at the start of a line it is a byte comparison except where the line begins
                // with characters ICU ignores (see the report).
                if (std.mem.startsWith(u8, comment, "JOBNAME:")) {
                    try l.addComments(previous, list);
                    list = .empty;
                    previous = comment[8..];
                }
                try list.append(l.arena, comment);
                off = 0;
            }
        }
        try l.addComments(previous, list);

        if (l.comments.get("")) |header_lines| {
            for (header_lines.items) |c| try l.w.print(";{s}\n", .{c});
            try l.w.writeByte('\n');
        }
    }

    /// Dictionary.Add: a name already present throws ArgumentException (Program.cs:809, :819).
    fn addComments(l: *Lister, job: []const u8, list: std.ArrayList([]const u8)) Error!void {
        const gop = try l.comments.getOrPut(l.arena, job);
        if (gop.found_existing) return fail(l.arena, l.fs.diag, "the description names job \"{s}\" twice (BESTDIS throws ArgumentException)", .{job});
        gop.value_ptr.* = list;
    }

    /// dumpUses, Program.cs:501: the plain count at 0x7C (seeked unchecked: -1 throws), then
    /// 0x100-byte XORed names.
    fn dumpUses(l: *Lister, header: []const u8) Error!void {
        try l.fs.seek(int32(header, 0x7C), "the uses list at 0x7C");
        const count = try l.fs.readInt32("the uses count");
        var i: i32 = 0;
        while (i < count) : (i += 1) {
            var name: [0x100]u8 = undefined;
            try l.fs.readDecrypted(&name, "a uses entry");
            try l.w.print(";Uses: {s}\n", .{trimNul(&name)});
        }
        try l.w.writeByte('\n');
    }

    /// dumpSsize, Program.cs:517: the string register size at 0x18, when not 0.
    fn dumpSsize(l: *Lister, header: []const u8) Error!void {
        const ssize = int32(header, 0x18);
        if (ssize != 0) try l.w.print("#SSIZE {d}\n\n", .{ssize});
    }

    /// dumpTables, Program.cs:424: the XORed count at 0x84 (seeked unchecked: -1 throws), then
    /// 0x50-byte entries; each table's cells are read from its column offset.
    fn dumpTables(l: *Lister, header: []const u8) Error!void {
        try l.fs.seek(int32(header, 0x84), "the table index at 0x84");
        var count_buf: [4]u8 = undefined;
        try l.fs.readDecrypted(&count_buf, "the table count");
        const count = std.mem.readInt(i32, &count_buf, .little);

        var line: std.ArrayList(u8) = .empty;
        var i: i32 = 0;
        while (i < count) : (i += 1) {
            var entry: [0x50]u8 = undefined;
            try l.fs.readDecrypted(&entry, "a table entry");
            const column_offset = int32(&entry, 0x40);
            const columns = int32(&entry, 0x48);
            const rows = int32(&entry, 0x4C);
            try l.w.print("TBEG \"{s}\"\n", .{trimNul(entry[0..0x40])});

            const saved = l.fs.pos;
            try l.fs.seek(column_offset, "a table's cells");
            try l.tableLine(&line, "HEAD ", columns);
            var r: i32 = 0;
            while (r < rows) : (r += 1) try l.tableLine(&line, "LINE ", columns);
            try l.w.writeAll("TEND\n\n");
            l.fs.pos = saved;
        }
        try l.w.writeByte('\n');
    }

    /// One HEAD or LINE: each cell as "cell", then the last ", " removed (sb.Remove(len - 2, 2)),
    /// which with no columns cuts the keyword itself to "HEA" or "LIN" (Program.cs:466, :489).
    fn tableLine(l: *Lister, line: *std.ArrayList(u8), keyword: []const u8, columns: i32) Error!void {
        line.clearRetainingCapacity();
        try line.appendSlice(l.arena, keyword);
        var c: i32 = 0;
        while (c < columns) : (c += 1) {
            // A cell is read a byte at a time up to its NUL, at most 1024 bytes; a longer one goes
            // on into the next cell (Program.cs:456).
            var cell: [1024]u8 = undefined;
            var k: usize = 0;
            while (k < cell.len) : (k += 1) {
                try l.fs.readDecrypted(cell[k..][0..1], "a table cell");
                if (cell[k] == 0) break;
            }
            try line.print(l.arena, "\"{s}\", ", .{cell[0..k]});
        }
        line.shrinkRetainingCapacity(line.items.len - 2);
        try line.append(l.arena, '\n');
        try l.w.writeAll(line.items);
    }

    /// dumpJobs, Program.cs:542: the plain count at 0x88, then 0x44-byte XORed entries (name,
    /// code offset); each job's comments, then its code.
    fn dumpJobs(l: *Lister, header: []const u8) Error!void {
        try l.fs.seek(int32(header, 0x88), "the job table at 0x88");
        const count = try l.fs.readInt32("the job count");
        var i: i32 = 0;
        while (i < count) : (i += 1) {
            var entry: [0x44]u8 = undefined;
            try l.fs.readDecrypted(&entry, "a job entry");
            const name = trimNul(entry[0..0x40]);
            const address = int32(&entry, 0x40);
            try l.w.print("{s}#\n", .{name});
            if (l.comments.get(name)) |list| {
                for (list.items) |c| try l.w.print(";    {s}\n", .{c});
                try l.w.writeAll(";\n");
            }
            const saved = l.fs.pos;
            try l.disassembleJob(address);
            l.fs.pos = saved;
            try l.w.writeAll("\n\n");
        }
    }

    const Line = struct { address: i32, text: []const u8 };

    /// disassembleJob, Program.cs:571: instructions from `address` to the second of two eoj in a
    /// row, then printed, each one a jump lands on with its label.
    fn disassembleJob(l: *Lister, address: i32) Error!void {
        try l.fs.seek(address, "a job's code");
        var lines: std.ArrayList(Line) = .empty;
        var labels: std.AutoHashMapUnmanaged(i32, void) = .empty;
        var found_first_eoj = false;
        while (true) {
            const at = try l.fs.position();
            var head: [2]u8 = undefined;
            try l.fs.readDecrypted(&head, "an instruction");
            const opcode = head[0];
            const mode0: Mode = @enumFromInt(head[1] >> 4);
            const mode1: Mode = @enumFromInt(head[1] & 0x0F);
            // ocList.First throws InvalidOperationException for a byte not in it (Program.cs:590).
            if (opcode >= mnemonics.len) return fail(l.arena, l.fs.diag, "opcode 0x{X:0>2} at 0x{X} is not in BESTDIS's table (InvalidOperationException)", .{ opcode, at });
            const arg0 = try l.opArg(mode0);
            const displacement = l.last_imm32;
            const arg1 = try l.opArg(mode1);
            var label_text: ?[]const u8 = null;
            if (near_address[opcode] and mode0 == .imm32) {
                // The target is the position after both operands plus the displacement, which
                // Program.cs:597 gets back from arg0's text ("#$<hex>.L"): the Imm32 itself.
                const target = (try l.fs.position()) +% displacement;
                try labels.put(l.arena, target, {});
                label_text = try std.fmt.allocPrint(l.arena, "__{X:0>8}", .{@as(u32, @bitCast(target))});
            }
            const a0 = label_text orelse arg0;
            const mnemonic = mnemonics[opcode];
            const text = if (a0) |x| (if (arg1) |y|
                try std.fmt.allocPrint(l.arena, "{s:<10} {s},{s}", .{ mnemonic, x, y })
            else
                try std.fmt.allocPrint(l.arena, "{s:<10} {s}", .{ mnemonic, x })) else mnemonic;
            try lines.append(l.arena, .{ .address = at, .text = text });

            if (opcode == 0x1D) {
                if (found_first_eoj) break;
                found_first_eoj = true;
            } else found_first_eoj = false;
        }
        for (lines.items) |line| {
            if (labels.contains(line.address)) {
                try l.w.print("__{X:0>8}: {s: >8}{s}\n", .{ @as(u32, @bitCast(line.address)), "", line.text });
            } else {
                try l.w.print("{s: >20}{s}\n", .{ "", line.text });
            }
        }
    }

    fn reg(l: *Lister, b: u8) Error![]const u8 {
        // oaList.First throws InvalidOperationException for a byte not in it (Program.cs:652).
        return registers[b] orelse fail(l.arena, l.fs.diag, "register 0x{X:0>2} at 0x{X} is not in BESTDIS's table (InvalidOperationException)", .{ b, l.fs.pos });
    }

    /// disassembleOpArg, Program.cs:639: one operand's text, null for none.
    fn opArg(l: *Lister, mode: Mode) Error!?[]const u8 {
        const a = l.arena;
        switch (mode) {
            .none => return null,
            .reg_s, .reg_ab, .reg_i, .reg_l => {
                var b: [1]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try l.reg(b[0]);
            },
            .imm8 => {
                var b: [1]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                if (isPrintable(b[0])) {
                    const v: []const u8 = switch (b[0]) {
                        '\t' => "\\t",
                        '\r' => "\\r",
                        '\n' => "\\n",
                        else => &b,
                    };
                    return try std.fmt.allocPrint(a, "#'{s}'", .{v});
                }
                return try std.fmt.allocPrint(a, "#${X}.B", .{b[0]});
            },
            .imm16 => {
                var b: [2]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "#${X}.I", .{std.mem.readInt(u16, &b, .little)});
            },
            .imm32 => {
                var b: [4]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                l.last_imm32 = std.mem.readInt(i32, &b, .little);
                return try std.fmt.allocPrint(a, "#${X}.L", .{std.mem.readInt(u32, &b, .little)});
            },
            .imm_str => {
                var len_buf: [2]u8 = undefined;
                try l.fs.readDecrypted(&len_buf, "an operand");
                const slen = std.mem.readInt(i16, &len_buf, .little);
                // new byte[slen] throws OverflowException for a negative length, and
                // buffer[slen - 1] IndexOutOfRangeException for 0 (Program.cs:693, :704).
                if (slen <= 0) return fail(a, l.fs.diag, "a string operand of length {d} before 0x{X} (BESTDIS throws)", .{ slen, l.fs.pos });
                const n: usize = @intCast(slen);
                const buf = try a.alloc(u8, n);
                try l.fs.readDecrypted(buf, "an operand");
                var printable = true;
                for (buf[0 .. n - 1]) |c| {
                    if (!isPrintable(c)) {
                        printable = false;
                        break;
                    }
                }
                if (printable and buf[n - 1] == 0) return try std.fmt.allocPrint(a, "\"{s}\"", .{buf[0 .. n - 1]});
                var out: std.ArrayList(u8) = .empty;
                try out.append(a, '{');
                for (buf, 0..) |c, i| {
                    if (i > 0) try out.append(a, ',');
                    try out.print(a, "${X:0>2}.B", .{c});
                }
                try out.append(a, '}');
                return out.items;
            },
            .idx_imm => {
                var b: [3]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[#${X}]", .{ try l.reg(b[0]), std.mem.readInt(u16, b[1..3], .little) });
            },
            .idx_reg => {
                var b: [2]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[{s}]", .{ try l.reg(b[0]), try l.reg(b[1]) });
            },
            .idx_reg_imm => {
                var b: [4]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[{s},#${X}]", .{ try l.reg(b[0]), try l.reg(b[1]), std.mem.readInt(u16, b[2..4], .little) });
            },
            .idx_imm_len_imm => {
                var b: [5]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[#${X}]#${X}", .{ try l.reg(b[0]), std.mem.readInt(u16, b[1..3], .little), std.mem.readInt(u16, b[3..5], .little) });
            },
            .idx_imm_len_reg => {
                var b: [4]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[#${X}]{s}", .{ try l.reg(b[0]), std.mem.readInt(u16, b[1..3], .little), try l.reg(b[3]) });
            },
            .idx_reg_len_imm => {
                var b: [4]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[{s}]#${X}", .{ try l.reg(b[0]), try l.reg(b[1]), std.mem.readInt(u16, b[2..4], .little) });
            },
            .idx_reg_len_reg => {
                var b: [3]u8 = undefined;
                try l.fs.readDecrypted(&b, "an operand");
                return try std.fmt.allocPrint(a, "{s}[{s}]{s}", .{ try l.reg(b[0]), try l.reg(b[1]), try l.reg(b[2]) });
            },
        }
    }
};

/// isPrintable, Program.cs:634.
fn isPrintable(b: u8) bool {
    return b == 9 or b == 10 or b == 13 or (b >= 32 and b < 127);
}

/// BESTDIS's ocList (Program.cs:170), indexed by opcode: 0x00 to 0xB7, each once. (Its two
/// trailing entries, jb and jnc, repeat 0x0E and 0x0F; ocList.First never reaches them.)
const mnemonics = [_][]const u8{
    "move",    "clear",    "comp",     "subb",     "adds",    "mult",     "divs",     "and",
    "or",      "xor",      "not",      "jump",     "jtsr",    "ret",      "jc",       "jae",
    "jz",      "jnz",      "jv",       "jnv",      "jmi",     "jpl",      "clrc",     "setc",
    "asr",     "lsl",      "lsr",      "asl",      "nop",     "eoj",      "push",     "pop",
    "scmp",    "scat",     "scut",     "slen",     "spaste",  "serase",   "xconnect", "xhangup",
    "xsetpar", "xawlen",   "xsend",    "xsendf",   "xrequf",  "xstopf",   "xkeyb",    "xstate",
    "xboot",   "xreset",   "xtype",    "xvers",    "ergb",    "ergw",     "ergd",     "ergi",
    "ergr",    "ergs",     "a2flt",    "fadd",     "fsub",    "fmul",     "fdiv",     "ergy",
    "enewset", "etag",     "xreps",    "gettmr",   "settmr",  "sett",     "clrt",     "jt",
    "jnt",     "addc",     "subc",     "break",    "clrv",    "eerr",     "popf",     "pushf",
    "atsp",    "swap",     "setspc",   "srevrs",   "stoken",  "parb",     "parw",     "parl",
    "pars",    "fclose",   "jg",       "jge",      "jl",      "jle",      "ja",       "jbe",
    "fopen",   "fread",    "freadln",  "fseek",    "fseekln", "ftell",    "ftellln",  "a2fix",
    "fix2flt", "parr",     "test",     "wait",     "date",    "time",     "xbatt",    "tosp",
    "xdownl",  "xgetport", "xignit",   "xloopt",   "xprog",   "xraw",     "xsetport", "xsireset",
    "xstoptr", "fix2hex",  "fix2dez",  "tabset",   "tabseek", "tabget",   "strcat",   "pary",
    "parn",    "ergc",     "ergl",     "tabline",  "xsendr",  "xrecv",    "xinfo",    "flt2a",
    "setflt",  "cfgig",    "cfgsg",    "cfgis",    "a2y",     "xparraw",  "hex2y",    "strcmp",
    "strlen",  "y2bcd",    "y2hex",    "shmset",   "shmget",  "ergsysi",  "flt2fix",  "iupdate",
    "irange",  "iincpos",  "tabseeku", "flt2y4",   "flt2y8",  "y42flt",   "y82flt",   "plink",
    "pcall",   "fcomp",    "plinkv",   "ppush",    "ppop",    "ppushflt", "ppopflt",  "ppushy",
    "ppopy",   "pjtsr",    "tabsetex", "ufix2dez", "generr",  "ticks",    "waitex",   "xopen",
    "xclose",  "xcloseex", "xswitch",  "xsendex",  "xrecvex", "ssize",    "tabcols",  "tabrows",
};

comptime {
    std.debug.assert(mnemonics.len == operand.opcode_count);
}

/// The opcodes whose arg0, when Imm32, is a near address (OpCode's arg0IsNearAddress, true).
const near_address = blk: {
    var t = [_]bool{false} ** mnemonics.len;
    for ([_]u8{ 0x0B, 0x0C, 0x0E, 0x0F, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x41, 0x47, 0x48, 0x5A, 0x5B, 0x5C, 0x5D, 0x5E, 0x5F }) |op| t[op] = true;
    break :blk t;
};

/// BESTDIS's oaList (Program.cs:86): the register names by byte; null for a byte not in it.
const registers = blk: {
    var t = [_]?[]const u8{null} ** 256;
    const hex = "0123456789ABCDEF";
    for (0..16) |i| t[0x00 + i] = "B" ++ hex[i .. i + 1];
    for (0..8) |i| t[0x10 + i] = "I" ++ hex[i .. i + 1];
    for (0..4) |i| t[0x18 + i] = "L" ++ hex[i .. i + 1];
    for (0..8) |i| t[0x1C + i] = "S" ++ hex[i .. i + 1];
    for (0..8) |i| t[0x24 + i] = "F" ++ hex[i .. i + 1];
    for (0..8) |i| t[0x2C + i] = "S" ++ hex[8 + i .. 9 + i];
    for (0..16) |i| t[0x80 + i] = "A" ++ hex[i .. i + 1];
    for (0..8) |i| t[0x90 + i] = "I" ++ hex[8 + i .. 9 + i];
    for (0..4) |i| t[0x98 + i] = "L" ++ hex[4 + i .. 5 + i];
    break :blk t;
};

// ---- tests ---------------------------------------------------------------------------------

const testing = std.testing;
const test_ecu = @import("../testing/ecu.zig");

/// One entry of policy/cases/golden/bestdis-listings.json, read strictly.
pub const GoldenEntry = struct { file: []const u8, bytes: u64, sha256: []const u8 };

/// policy/cases/golden/bestdis-listings.json: a string field must be a string token, a number a number.
pub fn golden(arena: std.mem.Allocator) ![]const GoldenEntry {
    const Raw = struct {
        file: Str,
        bytes: Num,
        sha256: Str,
        const Str = struct {
            s: []const u8,
            pub fn jsonParse(a: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Str {
                if (try source.peekNextTokenType() != .string) return error.UnexpectedToken;
                return .{ .s = try std.json.innerParse([]const u8, a, source, options) };
            }
        };
        const Num = struct {
            n: u64,
            pub fn jsonParse(a: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Num {
                if (try source.peekNextTokenType() != .number) return error.UnexpectedToken;
                const digits = switch (try source.nextAllocMax(a, .alloc_always, options.max_value_len.?)) {
                    .allocated_number => |d| d,
                    else => return error.UnexpectedToken,
                };
                return .{ .n = try std.fmt.parseInt(u64, digits, 10) };
            }
        };
    };
    const raw = try std.json.parseFromSliceLeaky([]const Raw, arena, golden_json, .{});
    const out = try arena.alloc(GoldenEntry, raw.len);
    for (raw, out) |r, *o| o.* = .{ .file = r.file.s, .bytes = r.bytes.n, .sha256 = r.sha256.s };
    return out;
}

/// The lower-case hex sha256 of `bytes`.
pub fn sha256Hex(bytes: []const u8) [64]u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(bytes, &digest, .{});
    return std.fmt.bytesToHex(digest, .lower);
}

test "the listing of each of upstream's five test SGBDs has the golden hash and length" {
    var arena_state = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var dir = try test_ecu.openTestEcu(testing.io);
    defer dir.close(testing.io);
    const entries = try golden(arena);
    try testing.expectEqual(5, entries.len);
    for (entries) |e| {
        const data = try dir.readFileAlloc(testing.io, e.file, arena, .limited(64 * 1024 * 1024));
        var out: std.Io.Writer.Allocating = .init(arena);
        write(&out.writer, arena, data) catch |err| {
            std.debug.print("{s}: {s}\n", .{ e.file, @errorName(err) });
            return err;
        };
        try testing.expectEqual(e.bytes, out.written().len);
        try testing.expectEqualStrings(e.sha256, &sha256Hex(out.written()));
    }
}

const SgbdBuilder = @import("../testing/sgbd_builder.zig").SgbdBuilder;
const best_asm = @import("../testing/best_asm.zig");

/// A builder's file made listable by BESTDIS: the builder leaves the version info (0x94) at -1
/// and, with no uses, 0x7C too, and BESTDIS seeks to both unchecked. This appends a version
/// info (BIP 07.01.00, revision 2.1, a date, an author, package 0x12345678) and an empty uses
/// list, and points the header at them.
fn listable(a: Allocator, b: *const SgbdBuilder) ![]u8 {
    const base = b.build();
    var info = [_]u8{0} ** 0x6C;
    info[0] = 0x00;
    info[1] = 0x01;
    info[2] = 0x07;
    std.mem.writeInt(i16, info[4..6], 1, .little);
    std.mem.writeInt(i16, info[6..8], 2, .little);
    @memcpy(info[0x08..][0..6], "Author");
    @memcpy(info[0x48..][0..24], "Thu Dec 12 00:11:04 2024");
    std.mem.writeInt(i32, info[0x68..0x6C], 0x12345678, .little);
    for (&info) |*x| x.* ^= sgbd.xor;
    const out = try std.mem.concat(a, u8, &.{ base, &info, &[_]u8{ 0, 0, 0, 0 } });
    std.mem.writeInt(i32, out[0x94..][0..4], @intCast(base.len), .little);
    if (int32(out, 0x7C) == -1) std.mem.writeInt(i32, out[0x7C..][0..4], @intCast(base.len + 0x6C), .little);
    return out;
}

fn listText(a: Allocator, data: []const u8) ![]const u8 {
    var out: std.Io.Writer.Allocating = .init(a);
    try write(&out.writer, a, data);
    return out.written();
}

/// The listing's lines from the first job's name on.
fn jobsPart(text: []const u8) []const u8 {
    return text[(std.mem.indexOf(u8, text, "\nA#\n") orelse return text) + 1 ..];
}

test "a jump with two Imm32 operands takes its target from the first" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var asm_: best_asm.Asm = .init(a);
    // jt #2.L, #$A.L: the target is the position after both operands (instruction 0 is 10
    // bytes long) plus 2, past clrc to nop. Taken from arg1 it would be 10 bytes on.
    const code = asm_.op("jt", .{ .imm32 = 2 }, .{ .imm32 = 10 }).op("clrc", .none, .none).op("nop", .none, .none).op("eoj", .none, .none).op("eoj", .none, .none).bytes();
    var b: SgbdBuilder = .init(a);
    _ = b.noInfo().job("A", "", code);
    const text = try listText(a, try listable(a, &b));
    const job_at: u32 = 0xA0;
    const expected = try std.fmt.allocPrint(a,
        \\A#
        \\                    jt         __{X:0>8},#$A.L
        \\                    clrc
        \\__{X:0>8}:         nop
        \\                    eoj
        \\                    eoj
        \\
        \\
        \\
    , .{ job_at + 12, job_at + 12 });
    try testing.expectEqualStrings(expected, jobsPart(text));
}

test "each operand form is printed as BESTDIS prints it, registers by BESTDIS's names" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const reg = best_asm.reg;
    var asm_: best_asm.Asm = .init(a);
    const code = asm_
        .op("move", .{ .reg_s = reg.S8 }, .{ .imm8 = 'A' })
        .op("move", .{ .reg_ab = reg.A0 }, .{ .imm8 = '\t' })
        .op("move", .{ .reg_i = reg.I8 }, .{ .imm8 = 5 })
        .op("move", .{ .reg_l = reg.L4 }, .{ .imm16 = 0xFFF0 })
        .op("move", .{ .reg_l = reg.L0 }, .{ .imm32 = 0xFFFFFFFF })
        .op("move", .{ .reg_s = reg.S0 }, .{ .imm_str = "AB\x00" })
        .op("move", .{ .reg_s = reg.S0 }, .{ .imm_str = "A\x01\x00" })
        .op("move", .{ .reg_s = reg.S0 }, .{ .imm_str = "AB" })
        .op("move", .{ .idx_imm = .{ .r = reg.S1, .idx = 0x10 } }, .{ .idx_reg = .{ .r = reg.S2, .ri = reg.B3 } })
        .op("move", .{ .idx_reg_imm = .{ .r = reg.S1, .ri = reg.I1, .inc = 0xFFFF } }, .{ .idx_imm_len_imm = .{ .r = reg.S2, .idx = 2, .len = 0xA } })
        .op("move", .{ .idx_imm_len_reg = .{ .r = reg.SF, .idx = 3, .rl = reg.L7 } }, .{ .idx_reg_len_imm = .{ .r = reg.S7, .ri = reg.IF, .len = 4 } })
        .op("move", .{ .idx_reg_len_reg = .{ .r = reg.S3, .ri = reg.B0, .rl = reg.BF } }, .none)
        .op("jump", .{ .imm16 = 2 }, .none)
        .op("eoj", .none, .none).op("eoj", .none, .none).bytes();
    var b: SgbdBuilder = .init(a);
    _ = b.noInfo().job("A", "", code);
    try testing.expectEqualStrings(
        \\A#
        \\                    move       S8,#'A'
        \\                    move       A0,#'\t'
        \\                    move       I8,#$5.B
        \\                    move       L4,#$FFF0.I
        \\                    move       L0,#$FFFFFFFF.L
        \\                    move       S0,"AB"
        \\                    move       S0,{$41.B,$01.B,$00.B}
        \\                    move       S0,{$41.B,$42.B}
        \\                    move       S1[#$10],S2[B3]
        \\                    move       S1[I1,#$FFFF],S2[#$2]#$A
        \\                    move       SF[#$3]L7,S7[IF]#$4
        \\                    move       S3[B0]BF
        \\                    jump       #$2.I
        \\                    eoj
        \\                    eoj
        \\
        \\
        \\
    , jobsPart(try listText(a, try listable(a, &b))));
}

// Quirk: BESTDIS reads "Last Changed" as the 0x24 bytes at 0x48 (Program.cs:536), which run
// into the package version at 0x68: a package version other than 0 lands in the date line,
// after the date's own NUL padding (TrimEnd trims only trailing NULs).
test "the header: version info, the description's lines before the first job, uses, SSIZE; then a job's comments" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var asm_: best_asm.Asm = .init(a);
    const code = asm_.op("eoj", .none, .none).op("eoj", .none, .none).bytes();
    var b: SgbdBuilder = .init(a);
    _ = b.info("ECU:X\r\nORIGIN:Y\n").job("A", "JOBCOMMENT:c\n", code).stringSize(2048).uses(&.{"base1"});
    try testing.expectEqualStrings(
        \\;BIP Version: 07.01.00
        \\;Revision Number: 2.1
        \\;Last Changed: Thu Dec 12 00:11:04 2024
    ++ "\x00" ** 8 ++ "\x78\x56\x34\x12\n" ++
        \\;By: Author
        \\;Package Version: 12345678
        \\
        \\;ECU:X
    ++ "\r\n" ++
        \\;ORIGIN:Y
        \\
        \\;Uses: base1
        \\
        \\#SSIZE 2048
        \\
        \\
        \\A#
        \\;    JOBNAME:A
        \\;    JOBCOMMENT:c
        \\;
        \\                    eoj
        \\                    eoj
        \\
        \\
        \\
    , try listText(a, try listable(a, &b)));
}

test "a table: TBEG, HEAD, LINE, TEND; with no columns its HEAD and LINE lose their last two characters" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var asm_: best_asm.Asm = .init(a);
    const code = asm_.op("eoj", .none, .none).op("eoj", .none, .none).bytes();
    var b: SgbdBuilder = .init(a);
    _ = b.noInfo().job("A", "", code).table("T", &.{ &.{ "NR", "TEXT" }, &.{ "1", "one" } });
    var data = try listable(a, &b);
    const whole = try listText(a, data);
    try testing.expect(std.mem.indexOf(u8, whole,
        \\
        \\TBEG "T"
        \\HEAD "NR", "TEXT"
        \\LINE "1", "one"
        \\TEND
        \\
        \\
        \\A#
        \\
    ) != null);
    // The column count is at 0x48 in the table's XORed 0x50-byte entry (sb.Remove(len - 2, 2)).
    const entry: usize = @intCast(int32(data, 0x84) + 4);
    std.mem.writeInt(i32, data[entry + 0x48 ..][0..4], @bitCast(@as(u32, 0xF7F7F7F7)), .little);
    const text = try listText(a, data);
    try testing.expect(std.mem.indexOf(u8, text, "TBEG \"T\"\nHEA\nLIN\nTEND\n") != null);
}

test "what BESTDIS throws on is NotSgbd: the same job described twice, an opcode or register outside its tables, an empty string operand, a seek to a negative offset" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var diag: Diagnostic = .{};
    var discard: std.Io.Writer.Discarding = .init(&.{});
    {
        var b: SgbdBuilder = .init(a);
        _ = b.job("A", "", null).job("A", "", null);
        try testing.expectError(error.NotSgbd, writeDiagnosed(&discard.writer, a, try listable(a, &b), &diag));
        try testing.expect(std.mem.indexOf(u8, diag.message, "twice") != null);
    }
    for ([_][]const u8{ &.{ 0xB8, 0x00 }, &.{ 0x00, 0x10, 0x34 }, &.{ 0x00, 0x80, 0x00, 0x00 } }) |code| {
        var b: SgbdBuilder = .init(a);
        _ = b.noInfo().job("A", "", code);
        try testing.expectError(error.NotSgbd, writeDiagnosed(&discard.writer, a, try listable(a, &b), &diag));
    }
    {
        var b: SgbdBuilder = .init(a);
        _ = b.noInfo().job("A", "", &.{ 0x1D, 0x00 });
        const data = try listable(a, &b);
        // The job's code offset (XORed, at 0x40 in its entry) set to -1.
        const entry: usize = @intCast(int32(data, 0x88) + 4);
        std.mem.writeInt(u32, data[entry + 0x40 ..][0..4], 0xFFFFFFFF ^ 0xF7F7F7F7, .little);
        try testing.expectError(error.NotSgbd, writeDiagnosed(&discard.writer, a, data, &diag));
        try testing.expect(std.mem.indexOf(u8, diag.message, "IOException") != null);
    }
}

test "a job whose code runs to the end of the file is NotSgbd, where BESTDIS lists stale buffers" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var b: SgbdBuilder = .init(a);
    _ = b.noInfo().job("A", "", &.{ 0x1D, 0x00 });
    const data = try listable(a, &b);
    // The job's code offset set to the file's last byte.
    const entry: usize = @intCast(int32(data, 0x88) + 4);
    std.mem.writeInt(u32, data[entry + 0x40 ..][0..4], @as(u32, @intCast(data.len - 1)) ^ 0xF7F7F7F7, .little);
    var diag: Diagnostic = .{};
    var discard: std.Io.Writer.Discarding = .init(&.{});
    try testing.expectError(error.NotSgbd, writeDiagnosed(&discard.writer, a, data, &diag));
    try testing.expect(std.mem.indexOf(u8, diag.message, "past the end of the file") != null);
}
