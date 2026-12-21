//! EdiabasLib's number parsing, casts and result formatting, as .NET runs them: EdiabasNet's
//! StringToValue and StringToFloat (EdiabasNet.cs:7202, :7263), FormatResult (:4199) and
//! RoundToSignificantDigits (:7186), with the .NET pieces they stand on written out here:
//! Convert.ToInt64(s, base) (ParseNumbers.StringToLong), double.Parse, C#'s casts of a double
//! (saturating on .NET 10), string.Format's "{0}" of a double, and its custom numeric formats
//! ("0.00", "0.000000E+000", "0000", "X08"). All text is Windows-1252 bytes, as a string
//! register holds it; Culture is CultureInfo.InvariantCulture (EdiabasNet.cs:2434).
//!
//! A double in a custom format is first cut to 15 significant digits, rounded from its exact
//! binary value with ties to even (.NET's Dragon4), and those digits are then rounded to the
//! format's places with ties away from zero (RoundNumber). Zig's std.fmt rounds the shortest
//! digits instead, so the exact digits are made here with a small big integer.
//!
//! Every case is held to policy/cases/golden/numeric-cases.json, which .NET wrote.

const std = @import("std");
const win1252 = @import("../win1252.zig");

// Parsing

pub const Parsed = struct { value: i64, valid: bool };

/// EdiabasNet.StringToValue(number, out valid) (EdiabasNet.cs:7202): trailing white space cut;
/// "0x" (any case) then a hex digit is Convert.ToInt64(rest, 16); "0y" is base 2; otherwise,
/// unless the first character is a letter or the text is "-" or "--", the text after leading
/// white space and before the first '.' or ',' is Convert.ToInt64(text, 10). A failed
/// conversion is 0 and not valid.
pub fn stringToValue(s: []const u8) Parsed {
    const invalid: Parsed = .{ .value = 0, .valid = false };
    var end = s.len;
    while (end > 0 and isWhite(s[end - 1])) end -= 1;
    const local = s[0..end];
    if (local.len == 0) return invalid;
    if (local.len >= 2 and local[0] == '0' and (local[1] == 'x' or local[1] == 'X')) {
        if (local.len > 2) {
            const first = std.ascii.toLower(local[2]);
            if (std.ascii.isDigit(first) or (first >= 'a' and first <= 'f')) {
                const v = convertToInt64(local[2..], 16) orelse return invalid;
                return .{ .value = v, .valid = true };
            }
        }
        return invalid;
    }
    if (local.len >= 2 and local[0] == '0' and (local[1] == 'y' or local[1] == 'Y')) {
        const v = convertToInt64(local[2..], 2) orelse return invalid;
        return .{ .value = v, .valid = true };
    }
    if (std.mem.eql(u8, local, "-") or std.mem.eql(u8, local, "--")) return invalid;
    if (isLetter(local[0])) return invalid;
    var start: usize = 0;
    while (start < local.len and isWhite(local[start])) start += 1;
    var conv = local[start..];
    if (std.mem.indexOfAny(u8, conv, ".,")) |cut| conv = conv[0..cut];
    const v = convertToInt64(conv, 10) orelse return invalid;
    return .{ .value = v, .valid = true };
}

/// Convert.ToInt64(s, radix): ParseNumbers.StringToLong with IsTight. An optional sign ('-'
/// only in base 10), "0x" skipped in base 16, then digits to the end; base 10 is signed and
/// overflow-checked, bases 2 and 16 fill 64 bits unsigned. Null where .NET throws.
fn convertToInt64(s: []const u8, radix: u64) ?i64 {
    if (s.len == 0) return null;
    var i: usize = 0;
    var negative = false;
    if (s[0] == '-') {
        if (radix != 10) return null;
        negative = true;
        i = 1;
    } else if (s[0] == '+') {
        i = 1;
    }
    if (radix == 16 and i + 1 < s.len and s[i] == '0' and (s[i + 1] == 'x' or s[i + 1] == 'X')) i += 2;
    const start = i;
    var result: u64 = 0;
    if (radix == 10) {
        const max: u64 = std.math.maxInt(i64) / 10;
        while (i < s.len) : (i += 1) {
            const d = digitValue(s[i], radix) orelse break;
            if (result > max or result > std.math.maxInt(i64)) return null;
            result = result * 10 + d;
        }
        if (result > std.math.maxInt(i64) and result != 0x8000000000000000) return null;
    } else {
        const max: u64 = std.math.maxInt(u64) / radix;
        while (i < s.len) : (i += 1) {
            const d = digitValue(s[i], radix) orelse break;
            if (result > max) return null;
            const next = result *% radix +% d;
            if (next < result) return null;
            result = next;
        }
    }
    if (i == start or i < s.len) return null;
    if (radix == 10) {
        if (result == 0x8000000000000000 and !negative) return null;
        const signed: i64 = @bitCast(result);
        return if (negative) 0 -% signed else signed;
    }
    return @bitCast(result);
}

/// ParseNumbers.IsDigit: ASCII 0-9, A-Z, a-z only.
fn digitValue(c: u8, radix: u64) ?u8 {
    const v: u8 = switch (c) {
        '0'...'9' => c - '0',
        'A'...'Z' => c - 'A' + 10,
        'a'...'z' => c - 'a' + 10,
        else => return null,
    };
    return if (v < radix) v else null;
}

/// Char.IsWhiteSpace of the byte's Windows-1252 character.
fn isWhite(b: u8) bool {
    return win1252.isWhiteSpace(win1252.decodeByte(b)) orelse false;
}

/// Char.IsLetter of the byte's Windows-1252 character (no Windows-1252 digit is outside 0-9).
fn isLetter(b: u8) bool {
    if (std.ascii.isDigit(b)) return false;
    return win1252.isLetterOrDigit(win1252.decodeByte(b)) orelse false;
}

pub const ParsedFloat = struct { value: f64, valid: bool };

/// double.NaN's bits on .NET.
const dotnet_nan: f64 = @bitCast(@as(u64, 0xFFF8000000000000));

/// EdiabasNet.StringToFloat(number, out valid) (EdiabasNet.cs:7263): a text with any
/// character outside ASCII is 0 and not valid; otherwise every ',' becomes '.' and the text is
/// double.Parse(text, InvariantCulture).
pub fn stringToFloat(s: []const u8) ParsedFloat {
    for (s) |b| {
        if (b >= 0x80) return .{ .value = 0, .valid = false };
    }
    const v = parseDouble(s) orelse return .{ .value = 0, .valid = false };
    return .{ .value = v, .valid = true };
}

/// Significant digits kept by parseDouble; later ones only mark the tail as not zero.
const parse_digits = 780;

/// double.Parse(s, InvariantCulture) on ASCII text, with ',' read as '.' (StringToFloat's
/// Replace): NumberStyles.Float | AllowThousands. ASCII white space (tab to CR, space) before
/// the sign and after the number, an optional sign, digits with at most one point and at least
/// one digit, an optional exponent (an 'e' with no digits after it is not consumed, so it is
/// left over and the parse fails), trailing NULs; else "Infinity", "-Infinity", "NaN", "+" with
/// either, or "-NaN", any case, after Trim. The value is correctly rounded. Null where .NET
/// throws.
fn parseDouble(s: []const u8) ?f64 {
    var i: usize = 0;
    while (i < s.len and isNumberWhite(s[i])) i += 1;
    var negative = false;
    if (i < s.len and (s[i] == '+' or s[i] == '-')) {
        negative = s[i] == '-';
        i += 1;
    }
    var digits: [parse_digits + 1]u8 = undefined;
    var n: usize = 0;
    var sticky = false;
    var any_digit = false;
    // The value is digits * 10^exp10.
    var exp10: i64 = 0;
    while (i < s.len and std.ascii.isDigit(s[i])) : (i += 1) {
        any_digit = true;
        if (n == 0 and s[i] == '0') continue;
        if (n < parse_digits) {
            digits[n] = s[i];
            n += 1;
        } else {
            sticky = sticky or s[i] != '0';
            exp10 += 1;
        }
    }
    if (i < s.len and (s[i] == '.' or s[i] == ',')) {
        i += 1;
        while (i < s.len and std.ascii.isDigit(s[i])) : (i += 1) {
            any_digit = true;
            if (n == 0 and s[i] == '0') {
                exp10 -= 1;
                continue;
            }
            if (n < parse_digits) {
                digits[n] = s[i];
                n += 1;
                exp10 -= 1;
            } else {
                sticky = sticky or s[i] != '0';
            }
        }
    }
    if (!any_digit) return special(s);
    if (i < s.len and (s[i] == 'e' or s[i] == 'E')) {
        var j = i + 1;
        var exp_negative = false;
        if (j < s.len and (s[j] == '+' or s[j] == '-')) {
            exp_negative = s[j] == '-';
            j += 1;
        }
        if (j < s.len and std.ascii.isDigit(s[j])) {
            var e: i64 = 0;
            while (j < s.len and std.ascii.isDigit(s[j])) : (j += 1) {
                if (e < 1_000_000_000) e = e * 10 + (s[j] - '0');
            }
            exp10 += if (exp_negative) -e else e;
            i = j;
        }
    }
    while (i < s.len and isNumberWhite(s[i])) i += 1;
    while (i < s.len and s[i] == 0) i += 1;
    if (i != s.len) return special(s);

    if (n == 0) return if (negative) -0.0 else 0.0;
    if (sticky) {
        digits[n] = '1';
        n += 1;
        exp10 -= 1;
    }
    // Far beyond any double either way: the same 0 or infinity.
    exp10 = std.math.clamp(exp10, -100_000, 100_000);
    var text: [parse_digits + 16]u8 = undefined;
    const t = std.fmt.bufPrint(&text, "{s}e{d}", .{ digits[0..n], exp10 }) catch return null;
    const v = std.fmt.parseFloat(f64, t) catch return null;
    return if (negative) -v else v;
}

/// .NET's IsWhite in number parsing: space and tab to carriage return.
fn isNumberWhite(c: u8) bool {
    return c == ' ' or (c >= 0x09 and c <= 0x0D);
}

/// Number.TryParseFloat's fallback for the symbols, on the text after Trim().
fn special(s: []const u8) ?f64 {
    var start: usize = 0;
    var end = s.len;
    while (start < end and isWhite(s[start])) start += 1;
    while (end > start and isWhite(s[end - 1])) end -= 1;
    const t = s[start..end];
    if (std.ascii.eqlIgnoreCase(t, "Infinity")) return std.math.inf(f64);
    if (std.ascii.eqlIgnoreCase(t, "-Infinity")) return -std.math.inf(f64);
    if (std.ascii.eqlIgnoreCase(t, "NaN")) return dotnet_nan;
    if (t.len > 0 and t[0] == '+') {
        if (std.ascii.eqlIgnoreCase(t[1..], "Infinity")) return std.math.inf(f64);
        if (std.ascii.eqlIgnoreCase(t[1..], "NaN")) return dotnet_nan;
        return null;
    }
    if (t.len > 0 and t[0] == '-' and std.ascii.eqlIgnoreCase(t[1..], "NaN")) return dotnet_nan;
    return null;
}

// Casts

/// (long)double as .NET 10 does it: toward zero, saturating at Int64's limits, NaN 0.
pub fn toLong(v: f64) i64 {
    if (std.math.isNan(v)) return 0;
    if (v >= 9223372036854775808.0) return std.math.maxInt(i64);
    if (v <= -9223372036854775808.0) return std.math.minInt(i64);
    return @intFromFloat(v);
}

/// (int)double on .NET 10: toward zero, saturating, NaN 0. (sbyte), (byte), (short) and
/// (ushort) of a double are this, then cut to size.
fn toInt32(v: f64) i32 {
    if (std.math.isNan(v)) return 0;
    if (v >= 2147483648.0) return std.math.maxInt(i32);
    if (v <= -2147483648.0) return std.math.minInt(i32);
    return @intFromFloat(v);
}

/// (uint)double on .NET 10: toward zero, saturating at 0 and UInt32's maximum, NaN 0.
pub fn toUInt32(v: f64) u32 {
    if (std.math.isNan(v)) return 0;
    if (v >= 4294967296.0) return std.math.maxInt(u32);
    if (v <= 0) return 0;
    return @intFromFloat(v);
}

// A double as text

/// string.Format(Culture, "{0}", double): the shortest digits that read back the same, fixed
/// unless the point would be more than 17 places right of the first digit or more than 3 left
/// of it (then d.dddE+XX, at least two exponent digits): 1E+16 is "10000000000000000", 1E+17
/// "1E+17", 0.0001 "0.0001", 1E-05 "1E-05" (dotnet 10). "-0", "NaN", "Infinity", "-Infinity".
/// The longest text is 24 bytes.
pub fn doubleToString(buf: *[32]u8, v: f64) []const u8 {
    var out: Out = .{ .buf = buf };
    if (std.math.isNan(v)) return out.done("NaN");
    if (std.math.isInf(v)) return out.done(if (v > 0) "Infinity" else "-Infinity");
    if (std.math.signbit(v)) out.put('-');
    if (v == 0) return out.done("0");
    // Ryu's shortest digits, as d.ddde-x or d.ddde+x.
    var sci_buf: [std.fmt.float.min_buffer_size]u8 = undefined;
    const sci = std.fmt.float.render(&sci_buf, @abs(v), .{ .mode = .scientific }) catch return out.done("?");
    const e = std.mem.indexOfScalar(u8, sci, 'e') orelse return out.done("?");
    const exponent = std.fmt.parseInt(i32, sci[e + 1 ..], 10) catch return out.done("?");
    var digit_buf: [20]u8 = undefined;
    var n: usize = 0;
    for (sci[0..e]) |c| {
        if (c == '.') continue;
        if (n == digit_buf.len) return out.done("?");
        digit_buf[n] = c;
        n += 1;
    }
    const digits = digit_buf[0..n];
    // The point's place counted from the first digit: 1 for 1.5, 0 for 0.5.
    const scale = exponent + 1;
    if (scale > 17 or scale < -3) {
        out.put(digits[0]);
        if (n > 1) {
            out.put('.');
            out.puts(digits[1..]);
        }
        out.put('E');
        out.put(if (exponent < 0) '-' else '+');
        const mag = @abs(exponent);
        if (mag < 10) out.put('0');
        var ebuf: [8]u8 = undefined;
        out.puts(std.fmt.bufPrint(&ebuf, "{d}", .{mag}) catch "?");
    } else if (scale <= 0) {
        out.puts("0.");
        for (0..@intCast(-scale)) |_| out.put('0');
        out.puts(digits);
    } else if (scale < n) {
        const point: usize = @intCast(scale);
        out.puts(digits[0..point]);
        out.put('.');
        out.puts(digits[point..]);
    } else {
        out.puts(digits);
        for (0..@as(usize, @intCast(scale)) - n) |_| out.put('0');
    }
    return out.done("");
}

/// A fixed buffer that doubleToString fills; its longest text fits.
const Out = struct {
    buf: *[32]u8,
    n: usize = 0,

    fn put(o: *Out, c: u8) void {
        if (o.n < o.buf.len) {
            o.buf[o.n] = c;
            o.n += 1;
        }
    }

    fn puts(o: *Out, s: []const u8) void {
        for (s) |c| o.put(c);
    }

    fn done(o: *Out, s: []const u8) []const u8 {
        o.puts(s);
        return o.buf[0..o.n];
    }
};

/// EdiabasNet.RoundToSignificantDigits (EdiabasNet.cs:7186): 0 stays 0; otherwise
/// scale = Math.Pow(10, Math.Floor(Math.Log10(|v|)) + 1) and the result is
/// scale * Math.Round(v / scale, digits), Math.Round rounding half to even. Math.Round throws
/// for more than 15 digits (ArgumentOutOfRangeException), which the caller (flt2a) must check
/// first; here such a count gives v unchanged.
pub fn roundToSignificantDigits(v: f64, digits: u32) f64 {
    if (v == 0) return 0;
    if (digits > 15) return v;
    // Math.Pow(10, NaN) is NaN, and so is the result.
    if (std.math.isNan(v)) return v;
    const log = @floor(@log10(@abs(v))) + 1;
    const scale = pow10(@intFromFloat(std.math.clamp(log, -400, 400)));
    return scale * mathRound(v / scale, digits);
}

/// Math.Pow(10, k) for a whole k: the double nearest 10^k (the C runtime's pow is that for
/// these).
fn pow10(k: i32) f64 {
    var buf: [16]u8 = undefined;
    const text = std.fmt.bufPrint(&buf, "1e{d}", .{k}) catch return std.math.nan(f64);
    return std.fmt.parseFloat(f64, text) catch std.math.nan(f64);
}

/// Math.Round(value, digits) with MidpointRounding.ToEven: below 1e16 in magnitude, value is
/// multiplied by 10^digits, rounded half to even and divided again; larger values are kept.
fn mathRound(value: f64, digits: u32) f64 {
    if (!(@abs(value) < 1e16)) return value;
    const power10 = pow10(@intCast(digits));
    return roundHalfEven(value * power10) / power10;
}

/// Math.Round(double): to the nearest integer, ties to even.
fn roundHalfEven(x: f64) f64 {
    const two52: f64 = 4503599627370496.0;
    const a = @abs(x);
    if (!(a < two52)) return x;
    const r = (a + two52) - two52;
    return std.math.copysign(r, x);
}

// Exact digits of a double

/// The decimal digits of a finite double's magnitude: value = 0.d1d2d3... * 10^scale, with no
/// leading or trailing zero digit (none at all for zero, scale 0). 767 digits are the most a
/// double needs.
const Decimal = struct {
    digits: [800]u8 = undefined,
    len: usize = 0,
    scale: i32 = 0,
    negative: bool = false,

    fn slice(d: *const Decimal) []const u8 {
        return d.digits[0..d.len];
    }

    /// The digit at place i (0 the first), '0' past the end or before the start.
    fn at(d: *const Decimal, i: i64) u8 {
        if (i < 0 or i >= d.len) return '0';
        return d.digits[@intCast(i)];
    }
};

/// A little-endian big integer of u32 limbs, big enough for 2^53 * 5^1074 (2,547 bits).
const Big = struct {
    limbs: [84]u32 = undefined,
    n: usize = 0,

    fn init(x: u64) Big {
        var b: Big = .{};
        b.limbs[0] = @truncate(x);
        b.limbs[1] = @truncate(x >> 32);
        b.n = 2;
        b.trim();
        return b;
    }

    fn trim(b: *Big) void {
        while (b.n > 0 and b.limbs[b.n - 1] == 0) b.n -= 1;
    }

    fn mul(b: *Big, m: u32) void {
        var carry: u64 = 0;
        for (b.limbs[0..b.n]) |*l| {
            const t = @as(u64, l.*) * m + carry;
            l.* = @truncate(t);
            carry = t >> 32;
        }
        if (carry != 0 and b.n < b.limbs.len) {
            b.limbs[b.n] = @truncate(carry);
            b.n += 1;
        }
    }

    fn mulPow(b: *Big, base: u32, chunk: u32, chunk_exp: u32, exp: u32) void {
        var e = exp;
        while (e >= chunk_exp) : (e -= chunk_exp) b.mul(chunk);
        var rest: u32 = 1;
        for (0..e) |_| rest *= base;
        b.mul(rest);
    }

    /// Divides by d, giving the remainder.
    fn div(b: *Big, d: u32) u32 {
        var rem: u64 = 0;
        var i = b.n;
        while (i > 0) {
            i -= 1;
            const cur = (rem << 32) | b.limbs[i];
            b.limbs[i] = @truncate(cur / d);
            rem = cur % d;
        }
        b.trim();
        return @truncate(rem);
    }
};

/// The exact decimal expansion of a finite double: m * 2^e2 is (m << e2) when e2 >= 0, and
/// (m * 5^-e2) / 10^-e2 when e2 < 0.
fn exactDecimal(v: f64) Decimal {
    var d: Decimal = .{ .negative = std.math.signbit(v) };
    const bits: u64 = @bitCast(v);
    const biased: i32 = @intCast((bits >> 52) & 0x7FF);
    const fraction = bits & ((@as(u64, 1) << 52) - 1);
    const m = if (biased == 0) fraction else fraction | (@as(u64, 1) << 52);
    if (m == 0) return d;
    const e2: i32 = if (biased == 0) -1074 else biased - 1075;
    var big = Big.init(m);
    if (e2 >= 0) {
        big.mulPow(2, 1 << 31, 31, @intCast(e2));
    } else {
        big.mulPow(5, 1220703125, 13, @intCast(-e2));
    }
    // Nine digits at a time, least significant first, into the end of tmp.
    var tmp: [810]u8 = undefined;
    var pos: usize = tmp.len;
    while (big.n > 0) {
        var chunk = big.div(1_000_000_000);
        for (0..9) |_| {
            pos -= 1;
            tmp[pos] = '0' + @as(u8, @intCast(chunk % 10));
            chunk /= 10;
        }
    }
    while (pos < tmp.len and tmp[pos] == '0') pos += 1;
    var end: usize = tmp.len;
    const total: i32 = @intCast(end - pos);
    while (end > pos and tmp[end - 1] == '0') end -= 1;
    const len = end - pos;
    @memcpy(d.digits[0..len], tmp[pos..end]);
    d.len = len;
    d.scale = if (e2 >= 0) total else total + e2;
    return d;
}

/// Cut to `places` significant digits. Ties go to even when `ties_even` (Dragon4 cutting the
/// exact value) and up otherwise (RoundNumber on digits already cut). Trailing zeros are
/// dropped; all digits rounding away leaves none, with scale 0 (the sign stays).
fn roundDigits(d: *Decimal, places: i64, ties_even: bool) void {
    if (places >= d.len) return;
    if (places < 0) {
        d.len = 0;
        d.scale = 0;
        return;
    }
    var i: usize = @intCast(places);
    const next = d.digits[i];
    const up = if (next > '5')
        true
    else if (next < '5')
        false
    else if (!ties_even)
        true
    else blk: {
        for (d.digits[i + 1 .. d.len]) |c| {
            if (c != '0') break :blk true;
        }
        break :blk i > 0 and (d.digits[i - 1] - '0') % 2 == 1;
    };
    if (up) {
        while (i > 0 and d.digits[i - 1] == '9') i -= 1;
        if (i > 0) {
            d.digits[i - 1] += 1;
        } else {
            d.scale += 1;
            d.digits[0] = '1';
            i = 1;
        }
    } else {
        while (i > 0 and d.digits[i - 1] == '0') i -= 1;
    }
    d.len = i;
    if (i == 0) d.scale = 0;
}

/// A double in .NET's custom format "0", "0.000..." (`decimals` zeros), or either followed by
/// "E+000" or "e+000" (`exponent`), Culture invariant: NumberToStringFormat on the double's
/// 15 significant digits. Not finite: "NaN", "Infinity", "-Infinity". A negative value keeps
/// its '-' even when it rounds to zero, and so does -0.
fn formatCustomDouble(list: *std.ArrayList(u8), arena: std.mem.Allocator, v: f64, decimals: usize, exponent: ?u8) !void {
    if (std.math.isNan(v)) return list.appendSlice(arena, "NaN");
    if (std.math.isInf(v)) return list.appendSlice(arena, if (v > 0) "Infinity" else "-Infinity");
    var d = exactDecimal(v);
    roundDigits(&d, 15, true);
    const places: i64 = @intCast(decimals);
    if (d.len > 0) {
        roundDigits(&d, if (exponent != null) 1 + places else d.scale + places, false);
    }
    if (d.negative) try list.append(arena, '-');
    if (exponent) |e| {
        try list.append(arena, d.at(0));
        if (decimals > 0) {
            try list.append(arena, '.');
            for (0..decimals) |k| try list.append(arena, d.at(@as(i64, @intCast(k)) + 1));
        }
        const exp10: i32 = if (d.len == 0) 0 else d.scale - 1;
        try list.append(arena, e);
        try list.append(arena, if (exp10 < 0) '-' else '+');
        return appendDecimal(list, arena, @abs(exp10), 3);
    }
    if (d.scale > 0) {
        var k: i64 = 0;
        while (k < d.scale) : (k += 1) try list.append(arena, d.at(k));
    } else {
        try list.append(arena, '0');
    }
    if (decimals > 0) {
        try list.append(arena, '.');
        for (0..decimals) |k| try list.append(arena, d.at(d.scale + @as(i64, @intCast(k))));
    }
}

// FormatResult

/// EdiabasNet.ResultType (EdiabasNet.cs:1473), in its order.
pub const ResultType = enum { B, W, D, Q, C, I, L, LL, R, S, Y };

/// A result's value as EdiabasNet.ResultData.OpData holds it: an Int64, a double, a string or
/// a byte array.
pub const Result = union(enum) { integer: i64, real: f64, text: []const u8, binary: []const u8 };

/// The largest L1 or L2 formatResult accepts; above it the format is null. Upstream has no cap.
pub const max_format_length = 1024;

/// EdiabasNet.FormatResult (EdiabasNet.cs:4199). null where upstream gives null.
///
/// The format, with white space removed: an optional '-' (left align; nothing after it is
/// null), then lengths "L1.L2" (each Convert.ToInt32, a leading '0' on L1 asks hex to pad with
/// zeros), an 'E' or 'e' before an 'R' (exponent form), and the conversion letter, the last
/// character: C B I W L D integer types, R real, T as is, X hex. Empty is T. Any other letter,
/// more than one '.', or a length .NET cannot read is null, and so is a binary value.
///
/// An L1 or L2 above max_format_length is null too, a cap upstream lacks.
///
/// Like upstream it looks only at the value, not at `t`. A text is read with StringToFloat
/// (0 when not valid) for every letter but T, and C B I W L D X are null unless StringToValue
/// finds it valid. A double cast to C B I W goes through Int32 (saturating) and is then cut;
/// to L, D and X it saturates to Int32 or UInt32. R and an empty format on a double use .NET's
/// custom formats ("0.000000" by default, "0.000000E+000" for T), padded with spaces to L1.
pub fn formatResult(arena: std.mem.Allocator, t: ResultType, v: Result, format: []const u8) std.mem.Allocator.Error!?[]const u8 {
    _ = t;
    var bare: std.ArrayList(u8) = .empty;
    for (format) |c| {
        if (!isRegexSpace(c)) try bare.append(arena, c);
    }

    var left_align = false;
    var zero_prefix = false;
    var length1: i32 = -1;
    var length2: i32 = -1;
    var convert_type: u8 = 'T';
    var exponent: ?u8 = null;
    if (bare.items.len > 0) {
        var p = bare.items;
        if (p[0] == '-') {
            left_align = true;
            p = p[1..];
            if (p.len == 0) return null;
        }
        convert_type = p[p.len - 1];
        p = p[0 .. p.len - 1];
        if (p.len > 0 and convert_type == 'R') {
            const last = p[p.len - 1];
            if (last == 'E' or last == 'e') {
                exponent = last;
                p = p[0 .. p.len - 1];
            }
        }
        if (p.len > 0) {
            var words = std.mem.splitScalar(u8, p, '.');
            const w0 = words.first();
            const w1 = words.next();
            if (words.next() != null) return null;
            if (w0.len > 0) {
                length1 = convertToInt32(w0) orelse return null;
                if (w0[0] == '0') zero_prefix = true;
            }
            if (w1) |w| {
                if (w.len > 0) length2 = convertToInt32(w) orelse return null;
            }
            // The cap upstream lacks: a width or digit count is otherwise allocated as given.
            if (length1 > max_format_length or length2 > max_format_length) return null;
        }
    }

    var value_int: i64 = 0;
    var value_double: f64 = 0;
    var value_is_double = false;
    var value_string: ?[]const u8 = null;
    switch (v) {
        .integer => |i| value_int = i,
        .real => |r| {
            value_double = r;
            value_is_double = true;
        },
        .text => |s| value_string = s,
        .binary => return null,
    }

    var valid_int = true;
    if (value_string != null and convert_type != 'T') {
        value_double = stringToFloat(value_string.?).value;
        value_is_double = true;
        valid_int = stringToValue(value_string.?).valid;
    }

    var conv_int: i64 = 0;
    var conv_double: f64 = 0;
    var conv_is_double = false;
    var hex = false;
    switch (convert_type) {
        'C', 'B', 'I', 'W', 'L', 'D', 'X' => {
            if (!valid_int) return null;
            const as32: i32 = if (value_is_double) toInt32(value_double) else @truncate(value_int);
            const asU32: u32 = if (value_is_double) toUInt32(value_double) else @truncate(@as(u64, @bitCast(value_int)));
            conv_int = switch (convert_type) {
                'C' => @as(i8, @truncate(as32)),
                'B' => @as(u8, @truncate(@as(u32, @bitCast(as32)))),
                'I' => @as(i16, @truncate(as32)),
                'W' => @as(u16, @truncate(@as(u32, @bitCast(as32)))),
                'L' => as32,
                else => asU32,
            };
            hex = convert_type == 'X';
        },
        'R' => {
            conv_double = if (value_is_double) value_double else @floatFromInt(value_int);
            conv_is_double = true;
        },
        'T' => {
            if (value_string) |s| {
                // Text: cut to L2, padded to L1.
                const kept = if (length2 >= 0 and length2 < s.len) s[0..@intCast(length2)] else s;
                return try pad(arena, kept, length1, left_align);
            }
            if (value_is_double) {
                conv_double = value_double;
                exponent = 'E';
                conv_is_double = true;
            } else {
                conv_int = value_int;
            }
        },
        else => return null,
    }

    var body: std.ArrayList(u8) = .empty;
    if (conv_is_double) {
        // "{0:0.000000}" by default; "{0:0}" with L1 or an L2 of 0; "{0:0.00}" for an L2 of 2;
        // then "E+000" (or "e+000") for the exponent form; padded by hand.
        const decimals: usize = if (length2 > 0) @intCast(length2) else if (length2 == 0 or length1 >= 0) 0 else 6;
        try formatCustomDouble(&body, arena, conv_double, decimals, exponent);
        return try pad(arena, body.items, length1, left_align);
    }
    if (!hex) {
        // "{0[,[-]L1][:00...]}": at least L2 digits after the sign, aligned to L1.
        if (conv_int < 0) try body.append(arena, '-');
        try appendDigits(&body, arena, @abs(conv_int), 10, if (length2 > 0) @intCast(length2) else 1);
        return try pad(arena, body.items, length1, left_align);
    }
    // "{0[,[-]L1]:X[0L1]}": upper-case hex, zero-padded to L1 when L1 begins with '0'.
    const min_digits: usize = if (length1 > 0 and zero_prefix) @intCast(length1) else 1;
    try appendDigits(&body, arena, @bitCast(conv_int), 16, min_digits);
    return try pad(arena, body.items, length1, left_align);
}

/// `v` in base 10 or 16 (upper case), zero-padded to at least `min_digits`.
fn appendDigits(list: *std.ArrayList(u8), arena: std.mem.Allocator, v: u64, base: u8, min_digits: usize) !void {
    var buf: [20]u8 = undefined;
    var pos: usize = buf.len;
    var rest = v;
    while (true) {
        pos -= 1;
        buf[pos] = "0123456789ABCDEF"[@intCast(rest % base)];
        rest /= base;
        if (rest == 0) break;
    }
    const n = buf.len - pos;
    if (min_digits > n) @memset(try list.addManyAsSlice(arena, min_digits - n), '0');
    try list.appendSlice(arena, buf[pos..]);
}

fn appendDecimal(list: *std.ArrayList(u8), arena: std.mem.Allocator, v: u64, min_digits: usize) !void {
    return appendDigits(list, arena, v, 10, min_digits);
}

/// .NET Regex \s on a Windows-1252 byte: tab to carriage return, space and no-break space.
fn isRegexSpace(c: u8) bool {
    return c == ' ' or (c >= 0x09 and c <= 0x0D) or c == 0xA0;
}

/// Convert.ToInt32(s, 10): ParseNumbers.StringToInt with IsTight. Null where .NET throws.
fn convertToInt32(s: []const u8) ?i32 {
    const v = convertToInt64(s, 10) orelse return null;
    return std.math.cast(i32, v);
}

/// `s` padded with spaces to `width` (none when width is negative), on the right when left
/// aligned.
fn pad(arena: std.mem.Allocator, s: []const u8, width: i32, left_align: bool) ![]const u8 {
    if (width < 0 or width <= s.len) return arena.dupe(u8, s);
    const w: usize = @intCast(width);
    const out = try arena.alloc(u8, w);
    if (left_align) {
        @memcpy(out[0..s.len], s);
        @memset(out[s.len..], ' ');
    } else {
        @memset(out[0 .. w - s.len], ' ');
        @memcpy(out[w - s.len ..], s);
    }
    return out;
}

// Tests: every case of policy/cases/golden/numeric-cases.json.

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

const Golden = struct {
    stringToValue: []const struct { in: Str, value: Str, valid: bool },
    stringToFloat: []const struct { in: Str, bits: Str, valid: bool },
    formatResult: []const struct { type: Str, value: Str, format: Str, out: ?Str },
    casts: []const struct { bits: Str, long: Str, int: Str, uint: Str, short: Str, ushort: Str, sbyte: Str, byte: Str },
};

fn golden(arena: std.mem.Allocator) !Golden {
    return std.json.parseFromSliceLeaky(Golden, arena, @embedFile("numeric_cases"), .{ .ignore_unknown_fields = true });
}

/// The golden file's UTF-8 as the Windows-1252 bytes a register holds; null for a character
/// outside Windows-1252.
fn toWin1252(arena: std.mem.Allocator, utf8: []const u8) !?[]const u8 {
    var out: std.ArrayList(u8) = .empty;
    var it = (try std.unicode.Utf8View.init(utf8)).iterator();
    next: while (it.nextCodepoint()) |cp| {
        for (0..256) |b| {
            if (win1252.decodeByte(@intCast(b)) == cp) {
                try out.append(arena, @intCast(b));
                continue :next;
            }
        }
        return null;
    }
    return out.items;
}

fn double(hex: []const u8) !f64 {
    return @bitCast(try std.fmt.parseInt(u64, hex, 16));
}

test "every stringToValue case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const g = try golden(a);
    try testing.expectEqual(40, g.stringToValue.len);
    var skipped: usize = 0;
    for (g.stringToValue) |c| {
        // "０" and "٣" cannot be a register's content.
        const in = try toWin1252(a, c.in.s) orelse {
            skipped += 1;
            continue;
        };
        const got = stringToValue(in);
        testing.expectEqual(Parsed{ .value = try std.fmt.parseInt(i64, c.value.s, 10), .valid = c.valid }, got) catch |e| {
            std.debug.print("in \"{s}\"\n", .{c.in.s});
            return e;
        };
    }
    try testing.expectEqual(2, skipped);
}

test "every stringToFloat case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const g = try golden(a);
    try testing.expectEqual(31, g.stringToFloat.len);
    var skipped: usize = 0;
    for (g.stringToFloat) |c| {
        // "１" cannot be a register's content.
        const in = try toWin1252(a, c.in.s) orelse {
            skipped += 1;
            continue;
        };
        const got = stringToFloat(in);
        const want_bits = try std.fmt.parseInt(u64, c.bits.s, 16);
        const got_bits: u64 = @bitCast(got.value);
        if (want_bits != got_bits or c.valid != got.valid) {
            std.debug.print("in \"{s}\": want {X:0>16} {}, got {X:0>16} {}\n", .{ c.in.s, want_bits, c.valid, got_bits, got.valid });
            return error.TestUnexpectedResult;
        }
    }
    try testing.expectEqual(1, skipped);
}

test "every casts case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const g = try golden(arena.allocator());
    try testing.expectEqual(25, g.casts.len);
    for (g.casts) |c| {
        const l = toLong(try double(c.bits.s));
        errdefer std.debug.print("bits {s}\n", .{c.bits.s});
        try testing.expectEqual(try std.fmt.parseInt(i64, c.long.s, 10), l);
        try testing.expectEqual(try std.fmt.parseInt(i32, c.int.s, 10), @as(i32, @truncate(l)));
        try testing.expectEqual(try std.fmt.parseInt(u32, c.uint.s, 10), @as(u32, @truncate(@as(u64, @bitCast(l)))));
        try testing.expectEqual(try std.fmt.parseInt(i16, c.short.s, 10), @as(i16, @truncate(l)));
        try testing.expectEqual(try std.fmt.parseInt(u16, c.ushort.s, 10), @as(u16, @truncate(@as(u64, @bitCast(l)))));
        try testing.expectEqual(try std.fmt.parseInt(i8, c.sbyte.s, 10), @as(i8, @truncate(l)));
        try testing.expectEqual(try std.fmt.parseInt(u8, c.byte.s, 10), @as(u8, @truncate(@as(u64, @bitCast(l)))));
    }
}

test "a format width or digit count above max_format_length is null; at it, padded" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    for ([_][]const u8{ "1025D", "-1025T", "01025X", "1.1025R", "1025.2R", "2147483647T" }) |f| {
        try testing.expectEqual(null, try formatResult(a, .L, .{ .integer = 7 }, f));
    }
    try testing.expectEqual(null, try formatResult(a, .S, .{ .text = "x" }, "1025T"));
    try testing.expectEqual(1024, (try formatResult(a, .L, .{ .integer = 7 }, "1024D")).?.len);
    try testing.expectEqual(1024, (try formatResult(a, .L, .{ .integer = 7 }, ".1024D")).?.len);
}

test "every formatResult case" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const g = try golden(a);
    try testing.expectEqual(7434, g.formatResult.len);
    var failed: usize = 0;
    var skipped: usize = 0;
    for (g.formatResult) |c| {
        const t = std.meta.stringToEnum(ResultType, c.type.s) orelse return error.UnknownType;
        const value: Result = switch (t) {
            .B, .W, .D, .C, .I, .L => .{ .integer = try std.fmt.parseInt(i64, c.value.s, 10) },
            .R => .{ .real = try double(c.value.s) },
            .S => .{ .text = try toWin1252(a, c.value.s) orelse {
                skipped += 1;
                continue;
            } },
            .Y => blk: {
                const bytes = try a.alloc(u8, c.value.s.len / 2);
                break :blk .{ .binary = try std.fmt.hexToBytes(bytes, c.value.s) };
            },
            .Q, .LL => return error.UnknownType,
        };
        const format = try toWin1252(a, c.format.s) orelse {
            skipped += 1;
            continue;
        };
        const want = if (c.out) |o| (try toWin1252(a, o.s) orelse return error.OutNotWin1252) else null;
        const got = try formatResult(a, t, value, format);
        const same = if (want == null or got == null) want == null and got == null else std.mem.eql(u8, want.?, got.?);
        if (!same) {
            failed += 1;
            if (failed <= 20) std.debug.print("{s} {s} \"{s}\": want \"{?s}\", got \"{?s}\"\n", .{ c.type.s, c.value.s, c.format.s, want, got });
        }
    }
    try testing.expectEqual(0, skipped);
    try testing.expectEqual(0, failed);
}

test "roundToSignificantDigits is upstream's" {
    // EdiabasNet.RoundToSignificantDigits's formula, as dotnet 10 runs it on macOS.
    const cases = [_]struct { f64, u32, u64 }{
        .{ 123.456, 0, 0x0000000000000000 }, // 0
        .{ 123.456, 4, 0x405EE00000000000 }, // 123.5
        .{ 123.456, 15, 0x405EDD2F1A9FBE77 }, // 123.456
        .{ -0.0012345, 0, 0x8000000000000000 }, // -0
        .{ -0.0012345, 4, 0xBF5437C5692B3CC5 }, // -0.001234
        .{ -0.0012345, 15, 0xBF5439DE481F5383 }, // -0.0012345000000000001
        .{ 1000, 0, 0x0000000000000000 }, // 0
        .{ 1000, 4, 0x408F400000000000 }, // 1000
        .{ 1000, 15, 0x408F400000000000 }, // 1000
        .{ 999.95, 0, 0x408F400000000000 }, // 1000
        .{ 999.95, 4, 0x408F400000000000 }, // 1000
        .{ 999.95, 15, 0x408F3F999999999A }, // 999.95
        .{ 2.5, 0, 0x0000000000000000 }, // 0
        .{ 2.5, 4, 0x4004000000000000 }, // 2.5
        .{ 2.5, 15, 0x4004000000000000 }, // 2.5
        .{ 1e300, 0, 0x0000000000000000 }, // 0
        .{ 1e300, 4, 0x7E37E43C8800759C }, // 1e300
        .{ 1e300, 15, 0x7E37E43C8800759C }, // 1e300
        .{ 5e-324, 0, 0x0000000000000000 }, // 0
        .{ 5e-324, 4, 0x0000000000000001 }, // 5e-324
        .{ 5e-324, 15, 0x0000000000000001 }, // 5e-324
        .{ 0.1, 0, 0x0000000000000000 }, // 0
        .{ 0.1, 4, 0x3FB999999999999A }, // 0.1
        .{ 0.1, 15, 0x3FB999999999999A }, // 0.1
    };
    for (cases) |c| {
        const got: u64 = @bitCast(roundToSignificantDigits(c[0], c[1]));
        testing.expectEqual(c[2], got) catch |e| {
            std.debug.print("{e} to {d} digits\n", .{ c[0], c[1] });
            return e;
        };
    }
    try testing.expectEqual(0, roundToSignificantDigits(0, 4));
    try testing.expect(std.math.isNan(roundToSignificantDigits(std.math.nan(f64), 4)));
    try testing.expect(std.math.isNan(roundToSignificantDigits(std.math.inf(f64), 4)));
}

test "doubleToString is .NET's" {
    var buf: [32]u8 = undefined;
    const cases = [_]struct { f64, []const u8 }{
        .{ 0, "0" },
        .{ -0.0, "-0" },
        .{ 0.1, "0.1" },
        // The plan's brief had 1E+15 here; dotnet 10 gives the digits up to 1E+17.
        .{ 1e15, "1000000000000000" },
        .{ 1e16, "10000000000000000" },
        .{ 1e17, "1E+17" },
        .{ 123456789012345680, "1.2345678901234568E+17" },
        .{ 12345678901234568, "12345678901234568" },
        .{ 14138618568598860, "14138618568598860" },
        .{ 1e-5, "1E-05" },
        .{ 0.0001, "0.0001" },
        .{ -1.5, "-1.5" },
        .{ 5e-324, "5E-324" },
        .{ -1.7976931348623157e308, "-1.7976931348623157E+308" },
        .{ -1.2345678901234567e-300, "-1.2345678901234568E-300" },
        .{ std.math.nan(f64), "NaN" },
        .{ std.math.inf(f64), "Infinity" },
        .{ -std.math.inf(f64), "-Infinity" },
    };
    for (cases) |c| try testing.expectEqualStrings(c[1], doubleToString(&buf, c[0]));
}
