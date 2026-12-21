//! EdiabasLib's error codes: EdiabasNet.ErrorCodes (EdiabasNet.cs:609) by number, the name .NET
//! gives each number, GetErrorDescription's text (:4188) and the trap bit SetError (:4140) takes
//! from _trapBitDict (:3178). The tables are upstream's, written out below; the tests hold every
//! entry to policy/cases/golden/numeric-cases.json (errorTexts, errorNames, trapBits), both ways.

const std = @import("std");

/// EdiabasNet.ErrorCodes by number.
pub const Code = enum(u32) { none = 0, _ };

// The codes upstream's interpreter raises or tests (EdOperations.cs, EdiabasNet.cs), named as
// upstream without the EDIABAS_ prefix, lower case.
pub const err_none: Code = @enumFromInt(0);
pub const ifh_0000: Code = @enumFromInt(10);
pub const ifh_0001: Code = @enumFromInt(11);
pub const ifh_0002: Code = @enumFromInt(12);
pub const ifh_0003: Code = @enumFromInt(13);
pub const ifh_0004: Code = @enumFromInt(14);
pub const ifh_0005: Code = @enumFromInt(15);
pub const ifh_0006: Code = @enumFromInt(16);
pub const ifh_0007: Code = @enumFromInt(17);
pub const ifh_0008: Code = @enumFromInt(18);
pub const ifh_0009: Code = @enumFromInt(19);
pub const ifh_0010: Code = @enumFromInt(20);
pub const ifh_0011: Code = @enumFromInt(21);
pub const ifh_0012: Code = @enumFromInt(22);
pub const ifh_0013: Code = @enumFromInt(23);
pub const ifh_0014: Code = @enumFromInt(24);
pub const ifh_0015: Code = @enumFromInt(25);
pub const ifh_0016: Code = @enumFromInt(26);
pub const ifh_0018: Code = @enumFromInt(28);
pub const ifh_0019: Code = @enumFromInt(29);
pub const ifh_0031: Code = @enumFromInt(41);
pub const ifh_0041: Code = @enumFromInt(51);
pub const ifh_0056: Code = @enumFromInt(206);
pub const ifh_0069: Code = @enumFromInt(219);
pub const ifh_0074: Code = @enumFromInt(224);
pub const bip_0000: Code = @enumFromInt(60);
pub const bip_0001: Code = @enumFromInt(61);
pub const bip_0002: Code = @enumFromInt(62);
pub const bip_0005: Code = @enumFromInt(65);
pub const bip_0006: Code = @enumFromInt(66);
pub const bip_0007: Code = @enumFromInt(67);
pub const bip_0008: Code = @enumFromInt(68);
pub const bip_0009: Code = @enumFromInt(69);
pub const bip_0010: Code = @enumFromInt(70);
pub const bip_0011: Code = @enumFromInt(71);
pub const run_0000: Code = @enumFromInt(250);
pub const sys_0002: Code = @enumFromInt(92);
pub const sys_0008: Code = @enumFromInt(98);
pub const sys_0010: Code = @enumFromInt(100);
pub const sys_0018: Code = @enumFromInt(108);
pub const error_last: Code = @enumFromInt(399);

/// The member of that name (any of a number's names), or null.
pub fn fromName(member: []const u8) ?Code {
    for (members) |m| {
        if (std.mem.eql(u8, m.name, member)) return @enumFromInt(m.code);
    }
    return null;
}

/// What .NET's ((ErrorCodes)code).ToString() gives: the member's name, or for a number two or
/// three members share, the one .NET's Enum.ToString picks (a binary search over the members
/// sorted by value, so not always the first; see `to_string_aliases`). Null for a number with no
/// member (.NET gives the number's digits there).
pub fn name(code: Code) ?[]const u8 {
    const n = @intFromEnum(code);
    for (to_string_aliases) |a| {
        if (a.code == n) return a.name;
    }
    for (members) |m| {
        if (m.code == n) return m.name;
    }
    return null;
}

/// EdiabasNet.GetErrorDescription (:4188): "" below EDIABAS_IFH_0000 or above
/// EDIABAS_ERROR_LAST, else ErrorDescription[code - EDIABAS_IFH_0000].
pub fn text(code: Code) []const u8 {
    const n = @intFromEnum(code);
    if (n < 10 or n - 10 >= descriptions.len) return "";
    return descriptions[n - 10];
}

/// The trap bit SetError (EdiabasNet.cs:4140) sets for an error: its _trapBitDict entry
/// (:3178, with the 7.6 and 7.7 additions upstream makes by default), 0 for any other code.
pub fn trapBit(code: Code) u5 {
    for (trap_bits) |t| {
        if (t.code == code) return t.bit;
    }
    return 0;
}

/// The error _trapBitDict holds for a trap bit, as OpEerr (EdOperations.cs:526) finds it by
/// walking the dictionary; null for a bit no entry has (0 among them). Each bit has at most one
/// entry, so the walk's order does not matter.
pub fn trapCode(bit: i32) ?Code {
    for (trap_bits) |t| {
        if (t.bit == bit) return t.code;
    }
    return null;
}

const Member = struct { name: []const u8, code: u32 };

/// The numbers several members share, and the member .NET's ToString gives for each where that
/// is not the first declared (golden errorNames).
const to_string_aliases = [_]Member{
    .{ .name = "EDIABAS_NET_LAST", .code = 199 },
    .{ .name = "EDIABAS_RUN_LAST", .code = 349 },
    .{ .name = "EDIABAS_SEC_LAST", .code = 399 },
};

/// EdiabasNet._trapBitDict (EdiabasNet.cs:3178).
const trap_bits = [_]struct { code: Code, bit: u5 }{
    .{ .code = @enumFromInt(62), .bit = 2 }, // EDIABAS_BIP_0002
    .{ .code = @enumFromInt(66), .bit = 6 }, // EDIABAS_BIP_0006
    .{ .code = @enumFromInt(71), .bit = 8 }, // EDIABAS_BIP_0011
    .{ .code = @enumFromInt(69), .bit = 9 }, // EDIABAS_BIP_0009
    .{ .code = @enumFromInt(70), .bit = 10 }, // EDIABAS_BIP_0010
    .{ .code = @enumFromInt(11), .bit = 11 }, // EDIABAS_IFH_0001
    .{ .code = @enumFromInt(12), .bit = 12 }, // EDIABAS_IFH_0002
    .{ .code = @enumFromInt(13), .bit = 13 }, // EDIABAS_IFH_0003
    .{ .code = @enumFromInt(14), .bit = 14 }, // EDIABAS_IFH_0004
    .{ .code = @enumFromInt(15), .bit = 15 }, // EDIABAS_IFH_0005
    .{ .code = @enumFromInt(16), .bit = 16 }, // EDIABAS_IFH_0006
    .{ .code = @enumFromInt(17), .bit = 17 }, // EDIABAS_IFH_0007
    .{ .code = @enumFromInt(18), .bit = 18 }, // EDIABAS_IFH_0008
    .{ .code = @enumFromInt(19), .bit = 19 }, // EDIABAS_IFH_0009
    .{ .code = @enumFromInt(20), .bit = 20 }, // EDIABAS_IFH_0010
    .{ .code = @enumFromInt(21), .bit = 21 }, // EDIABAS_IFH_0011
    .{ .code = @enumFromInt(22), .bit = 22 }, // EDIABAS_IFH_0012
    .{ .code = @enumFromInt(23), .bit = 23 }, // EDIABAS_IFH_0013
    .{ .code = @enumFromInt(24), .bit = 24 }, // EDIABAS_IFH_0014
    .{ .code = @enumFromInt(25), .bit = 25 }, // EDIABAS_IFH_0015
    .{ .code = @enumFromInt(26), .bit = 26 }, // EDIABAS_IFH_0016
    .{ .code = @enumFromInt(219), .bit = 28 }, // EDIABAS_IFH_0069
    .{ .code = @enumFromInt(224), .bit = 29 }, // EDIABAS_IFH_0074
};

/// EdiabasNet.ErrorCodes (EdiabasNet.cs:609), every member in numeric order; members that share a
/// number in declaration order.
const members = [_]Member{
    .{ .name = "EDIABAS_ERR_NONE", .code = 0 },
    .{ .name = "EDIABAS_IFH_0000", .code = 10 },
    .{ .name = "EDIABAS_IFH_0001", .code = 11 },
    .{ .name = "EDIABAS_IFH_0002", .code = 12 },
    .{ .name = "EDIABAS_IFH_0003", .code = 13 },
    .{ .name = "EDIABAS_IFH_0004", .code = 14 },
    .{ .name = "EDIABAS_IFH_0005", .code = 15 },
    .{ .name = "EDIABAS_IFH_0006", .code = 16 },
    .{ .name = "EDIABAS_IFH_0007", .code = 17 },
    .{ .name = "EDIABAS_IFH_0008", .code = 18 },
    .{ .name = "EDIABAS_IFH_0009", .code = 19 },
    .{ .name = "EDIABAS_IFH_0010", .code = 20 },
    .{ .name = "EDIABAS_IFH_0011", .code = 21 },
    .{ .name = "EDIABAS_IFH_0012", .code = 22 },
    .{ .name = "EDIABAS_IFH_0013", .code = 23 },
    .{ .name = "EDIABAS_IFH_0014", .code = 24 },
    .{ .name = "EDIABAS_IFH_0015", .code = 25 },
    .{ .name = "EDIABAS_IFH_0016", .code = 26 },
    .{ .name = "EDIABAS_IFH_0017", .code = 27 },
    .{ .name = "EDIABAS_IFH_0018", .code = 28 },
    .{ .name = "EDIABAS_IFH_0019", .code = 29 },
    .{ .name = "EDIABAS_IFH_0020", .code = 30 },
    .{ .name = "EDIABAS_IFH_0021", .code = 31 },
    .{ .name = "EDIABAS_IFH_0022", .code = 32 },
    .{ .name = "EDIABAS_IFH_0023", .code = 33 },
    .{ .name = "EDIABAS_IFH_0024", .code = 34 },
    .{ .name = "EDIABAS_IFH_0025", .code = 35 },
    .{ .name = "EDIABAS_IFH_0026", .code = 36 },
    .{ .name = "EDIABAS_IFH_0027", .code = 37 },
    .{ .name = "EDIABAS_IFH_0028", .code = 38 },
    .{ .name = "EDIABAS_IFH_0029", .code = 39 },
    .{ .name = "EDIABAS_IFH_0030", .code = 40 },
    .{ .name = "EDIABAS_IFH_0031", .code = 41 },
    .{ .name = "EDIABAS_IFH_0032", .code = 42 },
    .{ .name = "EDIABAS_IFH_0033", .code = 43 },
    .{ .name = "EDIABAS_IFH_0034", .code = 44 },
    .{ .name = "EDIABAS_IFH_0035", .code = 45 },
    .{ .name = "EDIABAS_IFH_0036", .code = 46 },
    .{ .name = "EDIABAS_IFH_0037", .code = 47 },
    .{ .name = "EDIABAS_IFH_0038", .code = 48 },
    .{ .name = "EDIABAS_IFH_0039", .code = 49 },
    .{ .name = "EDIABAS_IFH_0040", .code = 50 },
    .{ .name = "EDIABAS_IFH_0041", .code = 51 },
    .{ .name = "EDIABAS_IFH_0042", .code = 52 },
    .{ .name = "EDIABAS_IFH_0043", .code = 53 },
    .{ .name = "EDIABAS_IFH_0044", .code = 54 },
    .{ .name = "EDIABAS_IFH_0045", .code = 55 },
    .{ .name = "EDIABAS_IFH_0046", .code = 56 },
    .{ .name = "EDIABAS_IFH_0047", .code = 57 },
    .{ .name = "EDIABAS_IFH_0048", .code = 58 },
    .{ .name = "EDIABAS_IFH_0049", .code = 59 },
    .{ .name = "EDIABAS_IFH_LAST", .code = 59 },
    .{ .name = "EDIABAS_BIP_0000", .code = 60 },
    .{ .name = "EDIABAS_BIP_0001", .code = 61 },
    .{ .name = "EDIABAS_BIP_0002", .code = 62 },
    .{ .name = "EDIABAS_BIP_0003", .code = 63 },
    .{ .name = "EDIABAS_BIP_0004", .code = 64 },
    .{ .name = "EDIABAS_BIP_0005", .code = 65 },
    .{ .name = "EDIABAS_BIP_0006", .code = 66 },
    .{ .name = "EDIABAS_BIP_0007", .code = 67 },
    .{ .name = "EDIABAS_BIP_0008", .code = 68 },
    .{ .name = "EDIABAS_BIP_0009", .code = 69 },
    .{ .name = "EDIABAS_BIP_0010", .code = 70 },
    .{ .name = "EDIABAS_BIP_0011", .code = 71 },
    .{ .name = "EDIABAS_BIP_0012", .code = 72 },
    .{ .name = "EDIABAS_BIP_0013", .code = 73 },
    .{ .name = "EDIABAS_BIP_0014", .code = 74 },
    .{ .name = "EDIABAS_BIP_0015", .code = 75 },
    .{ .name = "EDIABAS_BIP_0016", .code = 76 },
    .{ .name = "EDIABAS_BIP_0017", .code = 77 },
    .{ .name = "EDIABAS_BIP_0018", .code = 78 },
    .{ .name = "EDIABAS_BIP_0019", .code = 79 },
    .{ .name = "EDIABAS_BIP_0020", .code = 80 },
    .{ .name = "EDIABAS_BIP_0021", .code = 81 },
    .{ .name = "EDIABAS_BIP_0022", .code = 82 },
    .{ .name = "EDIABAS_BIP_0023", .code = 83 },
    .{ .name = "EDIABAS_BIP_0024", .code = 84 },
    .{ .name = "EDIABAS_BIP_0025", .code = 85 },
    .{ .name = "EDIABAS_BIP_0026", .code = 86 },
    .{ .name = "EDIABAS_BIP_0027", .code = 87 },
    .{ .name = "EDIABAS_BIP_0028", .code = 88 },
    .{ .name = "EDIABAS_BIP_0029", .code = 89 },
    .{ .name = "EDIABAS_BIP_LAST", .code = 89 },
    .{ .name = "EDIABAS_SYS_0000", .code = 90 },
    .{ .name = "EDIABAS_SYS_0001", .code = 91 },
    .{ .name = "EDIABAS_SYS_0002", .code = 92 },
    .{ .name = "EDIABAS_SYS_0003", .code = 93 },
    .{ .name = "EDIABAS_SYS_0004", .code = 94 },
    .{ .name = "EDIABAS_SYS_0005", .code = 95 },
    .{ .name = "EDIABAS_SYS_0006", .code = 96 },
    .{ .name = "EDIABAS_SYS_0007", .code = 97 },
    .{ .name = "EDIABAS_SYS_0008", .code = 98 },
    .{ .name = "EDIABAS_SYS_0009", .code = 99 },
    .{ .name = "EDIABAS_SYS_0010", .code = 100 },
    .{ .name = "EDIABAS_SYS_0011", .code = 101 },
    .{ .name = "EDIABAS_SYS_0012", .code = 102 },
    .{ .name = "EDIABAS_SYS_0013", .code = 103 },
    .{ .name = "EDIABAS_SYS_0014", .code = 104 },
    .{ .name = "EDIABAS_SYS_0015", .code = 105 },
    .{ .name = "EDIABAS_SYS_0016", .code = 106 },
    .{ .name = "EDIABAS_SYS_0017", .code = 107 },
    .{ .name = "EDIABAS_SYS_0018", .code = 108 },
    .{ .name = "EDIABAS_SYS_0019", .code = 109 },
    .{ .name = "EDIABAS_SYS_0020", .code = 110 },
    .{ .name = "EDIABAS_SYS_0021", .code = 111 },
    .{ .name = "EDIABAS_SYS_0022", .code = 112 },
    .{ .name = "EDIABAS_SYS_0023", .code = 113 },
    .{ .name = "EDIABAS_SYS_0024", .code = 114 },
    .{ .name = "EDIABAS_SYS_0025", .code = 115 },
    .{ .name = "EDIABAS_SYS_0026", .code = 116 },
    .{ .name = "EDIABAS_SYS_0027", .code = 117 },
    .{ .name = "EDIABAS_SYS_0028", .code = 118 },
    .{ .name = "EDIABAS_SYS_0029", .code = 119 },
    .{ .name = "EDIABAS_SYS_LAST", .code = 119 },
    .{ .name = "EDIABAS_API_0000", .code = 120 },
    .{ .name = "EDIABAS_API_0001", .code = 121 },
    .{ .name = "EDIABAS_API_0002", .code = 122 },
    .{ .name = "EDIABAS_API_0003", .code = 123 },
    .{ .name = "EDIABAS_API_0004", .code = 124 },
    .{ .name = "EDIABAS_API_0005", .code = 125 },
    .{ .name = "EDIABAS_API_0006", .code = 126 },
    .{ .name = "EDIABAS_API_0007", .code = 127 },
    .{ .name = "EDIABAS_API_0008", .code = 128 },
    .{ .name = "EDIABAS_API_0009", .code = 129 },
    .{ .name = "EDIABAS_API_0010", .code = 130 },
    .{ .name = "EDIABAS_API_0011", .code = 131 },
    .{ .name = "EDIABAS_API_0012", .code = 132 },
    .{ .name = "EDIABAS_API_0013", .code = 133 },
    .{ .name = "EDIABAS_API_0014", .code = 134 },
    .{ .name = "EDIABAS_API_0015", .code = 135 },
    .{ .name = "EDIABAS_API_0016", .code = 136 },
    .{ .name = "EDIABAS_API_0017", .code = 137 },
    .{ .name = "EDIABAS_API_0018", .code = 138 },
    .{ .name = "EDIABAS_API_0019", .code = 139 },
    .{ .name = "EDIABAS_API_0020", .code = 140 },
    .{ .name = "EDIABAS_API_0021", .code = 141 },
    .{ .name = "EDIABAS_API_0022", .code = 142 },
    .{ .name = "EDIABAS_API_0023", .code = 143 },
    .{ .name = "EDIABAS_API_0024", .code = 144 },
    .{ .name = "EDIABAS_API_0025", .code = 145 },
    .{ .name = "EDIABAS_API_0026", .code = 146 },
    .{ .name = "EDIABAS_API_0027", .code = 147 },
    .{ .name = "EDIABAS_API_0028", .code = 148 },
    .{ .name = "EDIABAS_API_0029", .code = 149 },
    .{ .name = "EDIABAS_API_LAST", .code = 149 },
    .{ .name = "EDIABAS_NET_0000", .code = 150 },
    .{ .name = "EDIABAS_NET_0001", .code = 151 },
    .{ .name = "EDIABAS_NET_0002", .code = 152 },
    .{ .name = "EDIABAS_NET_0003", .code = 153 },
    .{ .name = "EDIABAS_NET_0004", .code = 154 },
    .{ .name = "EDIABAS_NET_0005", .code = 155 },
    .{ .name = "EDIABAS_NET_0006", .code = 156 },
    .{ .name = "EDIABAS_NET_0007", .code = 157 },
    .{ .name = "EDIABAS_NET_0008", .code = 158 },
    .{ .name = "EDIABAS_NET_0009", .code = 159 },
    .{ .name = "EDIABAS_NET_0010", .code = 160 },
    .{ .name = "EDIABAS_NET_0011", .code = 161 },
    .{ .name = "EDIABAS_NET_0012", .code = 162 },
    .{ .name = "EDIABAS_NET_0013", .code = 163 },
    .{ .name = "EDIABAS_NET_0014", .code = 164 },
    .{ .name = "EDIABAS_NET_0015", .code = 165 },
    .{ .name = "EDIABAS_NET_0016", .code = 166 },
    .{ .name = "EDIABAS_NET_0017", .code = 167 },
    .{ .name = "EDIABAS_NET_0018", .code = 168 },
    .{ .name = "EDIABAS_NET_0019", .code = 169 },
    .{ .name = "EDIABAS_NET_0020", .code = 170 },
    .{ .name = "EDIABAS_NET_0021", .code = 171 },
    .{ .name = "EDIABAS_NET_0022", .code = 172 },
    .{ .name = "EDIABAS_NET_0023", .code = 173 },
    .{ .name = "EDIABAS_NET_0024", .code = 174 },
    .{ .name = "EDIABAS_NET_0025", .code = 175 },
    .{ .name = "EDIABAS_NET_0026", .code = 176 },
    .{ .name = "EDIABAS_NET_0027", .code = 177 },
    .{ .name = "EDIABAS_NET_0028", .code = 178 },
    .{ .name = "EDIABAS_NET_0029", .code = 179 },
    .{ .name = "EDIABAS_NET_0030", .code = 180 },
    .{ .name = "EDIABAS_NET_0031", .code = 181 },
    .{ .name = "EDIABAS_NET_0032", .code = 182 },
    .{ .name = "EDIABAS_NET_0033", .code = 183 },
    .{ .name = "EDIABAS_NET_0034", .code = 184 },
    .{ .name = "EDIABAS_NET_0035", .code = 185 },
    .{ .name = "EDIABAS_NET_0036", .code = 186 },
    .{ .name = "EDIABAS_NET_0037", .code = 187 },
    .{ .name = "EDIABAS_NET_0038", .code = 188 },
    .{ .name = "EDIABAS_NET_0039", .code = 189 },
    .{ .name = "EDIABAS_NET_0040", .code = 190 },
    .{ .name = "EDIABAS_NET_0041", .code = 191 },
    .{ .name = "EDIABAS_NET_0042", .code = 192 },
    .{ .name = "EDIABAS_NET_0043", .code = 193 },
    .{ .name = "EDIABAS_NET_0044", .code = 194 },
    .{ .name = "EDIABAS_NET_0045", .code = 195 },
    .{ .name = "EDIABAS_NET_0046", .code = 196 },
    .{ .name = "EDIABAS_NET_0047", .code = 197 },
    .{ .name = "EDIABAS_NET_0048", .code = 198 },
    .{ .name = "EDIABAS_NET_0049", .code = 199 },
    .{ .name = "EDIABAS_NET_LAST", .code = 199 },
    .{ .name = "EDIABAS_IFH_0050", .code = 200 },
    .{ .name = "EDIABAS_IFH_0051", .code = 201 },
    .{ .name = "EDIABAS_IFH_0052", .code = 202 },
    .{ .name = "EDIABAS_IFH_0053", .code = 203 },
    .{ .name = "EDIABAS_IFH_0054", .code = 204 },
    .{ .name = "EDIABAS_IFH_0055", .code = 205 },
    .{ .name = "EDIABAS_IFH_0056", .code = 206 },
    .{ .name = "EDIABAS_IFH_0057", .code = 207 },
    .{ .name = "EDIABAS_IFH_0058", .code = 208 },
    .{ .name = "EDIABAS_IFH_0059", .code = 209 },
    .{ .name = "EDIABAS_IFH_0060", .code = 210 },
    .{ .name = "EDIABAS_IFH_0061", .code = 211 },
    .{ .name = "EDIABAS_IFH_0062", .code = 212 },
    .{ .name = "EDIABAS_IFH_0063", .code = 213 },
    .{ .name = "EDIABAS_IFH_0064", .code = 214 },
    .{ .name = "EDIABAS_IFH_0065", .code = 215 },
    .{ .name = "EDIABAS_IFH_0066", .code = 216 },
    .{ .name = "EDIABAS_IFH_0067", .code = 217 },
    .{ .name = "EDIABAS_IFH_0068", .code = 218 },
    .{ .name = "EDIABAS_IFH_0069", .code = 219 },
    .{ .name = "EDIABAS_IFH_0070", .code = 220 },
    .{ .name = "EDIABAS_IFH_0071", .code = 221 },
    .{ .name = "EDIABAS_IFH_0072", .code = 222 },
    .{ .name = "EDIABAS_IFH_0073", .code = 223 },
    .{ .name = "EDIABAS_IFH_0074", .code = 224 },
    .{ .name = "EDIABAS_IFH_0075", .code = 225 },
    .{ .name = "EDIABAS_IFH_0076", .code = 226 },
    .{ .name = "EDIABAS_IFH_0077", .code = 227 },
    .{ .name = "EDIABAS_IFH_0078", .code = 228 },
    .{ .name = "EDIABAS_IFH_0079", .code = 229 },
    .{ .name = "EDIABAS_IFH_0080", .code = 230 },
    .{ .name = "EDIABAS_IFH_0081", .code = 231 },
    .{ .name = "EDIABAS_IFH_0082", .code = 232 },
    .{ .name = "EDIABAS_IFH_0083", .code = 233 },
    .{ .name = "EDIABAS_IFH_0084", .code = 234 },
    .{ .name = "EDIABAS_IFH_0085", .code = 235 },
    .{ .name = "EDIABAS_IFH_0086", .code = 236 },
    .{ .name = "EDIABAS_IFH_0087", .code = 237 },
    .{ .name = "EDIABAS_IFH_0088", .code = 238 },
    .{ .name = "EDIABAS_IFH_0089", .code = 239 },
    .{ .name = "EDIABAS_IFH_0090", .code = 240 },
    .{ .name = "EDIABAS_IFH_0091", .code = 241 },
    .{ .name = "EDIABAS_IFH_0092", .code = 242 },
    .{ .name = "EDIABAS_IFH_0093", .code = 243 },
    .{ .name = "EDIABAS_IFH_0094", .code = 244 },
    .{ .name = "EDIABAS_IFH_0095", .code = 245 },
    .{ .name = "EDIABAS_IFH_0096", .code = 246 },
    .{ .name = "EDIABAS_IFH_0097", .code = 247 },
    .{ .name = "EDIABAS_IFH_0098", .code = 248 },
    .{ .name = "EDIABAS_IFH_0099", .code = 249 },
    .{ .name = "EDIABAS_IFH_LAST2", .code = 249 },
    .{ .name = "EDIABAS_RUN_0000", .code = 250 },
    .{ .name = "EDIABAS_RUN_0001", .code = 251 },
    .{ .name = "EDIABAS_RUN_0002", .code = 252 },
    .{ .name = "EDIABAS_RUN_0003", .code = 253 },
    .{ .name = "EDIABAS_RUN_0004", .code = 254 },
    .{ .name = "EDIABAS_RUN_0005", .code = 255 },
    .{ .name = "EDIABAS_RUN_0006", .code = 256 },
    .{ .name = "EDIABAS_RUN_0007", .code = 257 },
    .{ .name = "EDIABAS_RUN_0008", .code = 258 },
    .{ .name = "EDIABAS_RUN_0009", .code = 259 },
    .{ .name = "EDIABAS_RUN_0010", .code = 260 },
    .{ .name = "EDIABAS_RUN_0011", .code = 261 },
    .{ .name = "EDIABAS_RUN_0012", .code = 262 },
    .{ .name = "EDIABAS_RUN_0013", .code = 263 },
    .{ .name = "EDIABAS_RUN_0014", .code = 264 },
    .{ .name = "EDIABAS_RUN_0015", .code = 265 },
    .{ .name = "EDIABAS_RUN_0016", .code = 266 },
    .{ .name = "EDIABAS_RUN_0017", .code = 267 },
    .{ .name = "EDIABAS_RUN_0018", .code = 268 },
    .{ .name = "EDIABAS_RUN_0019", .code = 269 },
    .{ .name = "EDIABAS_RUN_0020", .code = 270 },
    .{ .name = "EDIABAS_RUN_0021", .code = 271 },
    .{ .name = "EDIABAS_RUN_0022", .code = 272 },
    .{ .name = "EDIABAS_RUN_0023", .code = 273 },
    .{ .name = "EDIABAS_RUN_0024", .code = 274 },
    .{ .name = "EDIABAS_RUN_0025", .code = 275 },
    .{ .name = "EDIABAS_RUN_0026", .code = 276 },
    .{ .name = "EDIABAS_RUN_0027", .code = 277 },
    .{ .name = "EDIABAS_RUN_0028", .code = 278 },
    .{ .name = "EDIABAS_RUN_0029", .code = 279 },
    .{ .name = "EDIABAS_RUN_0030", .code = 280 },
    .{ .name = "EDIABAS_RUN_0031", .code = 281 },
    .{ .name = "EDIABAS_RUN_0032", .code = 282 },
    .{ .name = "EDIABAS_RUN_0033", .code = 283 },
    .{ .name = "EDIABAS_RUN_0034", .code = 284 },
    .{ .name = "EDIABAS_RUN_0035", .code = 285 },
    .{ .name = "EDIABAS_RUN_0036", .code = 286 },
    .{ .name = "EDIABAS_RUN_0037", .code = 287 },
    .{ .name = "EDIABAS_RUN_0038", .code = 288 },
    .{ .name = "EDIABAS_RUN_0039", .code = 289 },
    .{ .name = "EDIABAS_RUN_0040", .code = 290 },
    .{ .name = "EDIABAS_RUN_0041", .code = 291 },
    .{ .name = "EDIABAS_RUN_0042", .code = 292 },
    .{ .name = "EDIABAS_RUN_0043", .code = 293 },
    .{ .name = "EDIABAS_RUN_0044", .code = 294 },
    .{ .name = "EDIABAS_RUN_0045", .code = 295 },
    .{ .name = "EDIABAS_RUN_0046", .code = 296 },
    .{ .name = "EDIABAS_RUN_0047", .code = 297 },
    .{ .name = "EDIABAS_RUN_0048", .code = 298 },
    .{ .name = "EDIABAS_RUN_0049", .code = 299 },
    .{ .name = "EDIABAS_RUN_0050", .code = 300 },
    .{ .name = "EDIABAS_RUN_0051", .code = 301 },
    .{ .name = "EDIABAS_RUN_0052", .code = 302 },
    .{ .name = "EDIABAS_RUN_0053", .code = 303 },
    .{ .name = "EDIABAS_RUN_0054", .code = 304 },
    .{ .name = "EDIABAS_RUN_0055", .code = 305 },
    .{ .name = "EDIABAS_RUN_0056", .code = 306 },
    .{ .name = "EDIABAS_RUN_0057", .code = 307 },
    .{ .name = "EDIABAS_RUN_0058", .code = 308 },
    .{ .name = "EDIABAS_RUN_0059", .code = 309 },
    .{ .name = "EDIABAS_RUN_0060", .code = 310 },
    .{ .name = "EDIABAS_RUN_0061", .code = 311 },
    .{ .name = "EDIABAS_RUN_0062", .code = 312 },
    .{ .name = "EDIABAS_RUN_0063", .code = 313 },
    .{ .name = "EDIABAS_RUN_0064", .code = 314 },
    .{ .name = "EDIABAS_RUN_0065", .code = 315 },
    .{ .name = "EDIABAS_RUN_0066", .code = 316 },
    .{ .name = "EDIABAS_RUN_0067", .code = 317 },
    .{ .name = "EDIABAS_RUN_0068", .code = 318 },
    .{ .name = "EDIABAS_RUN_0069", .code = 319 },
    .{ .name = "EDIABAS_RUN_0070", .code = 320 },
    .{ .name = "EDIABAS_RUN_0071", .code = 321 },
    .{ .name = "EDIABAS_RUN_0072", .code = 322 },
    .{ .name = "EDIABAS_RUN_0073", .code = 323 },
    .{ .name = "EDIABAS_RUN_0074", .code = 324 },
    .{ .name = "EDIABAS_RUN_0075", .code = 325 },
    .{ .name = "EDIABAS_RUN_0076", .code = 326 },
    .{ .name = "EDIABAS_RUN_0077", .code = 327 },
    .{ .name = "EDIABAS_RUN_0078", .code = 328 },
    .{ .name = "EDIABAS_RUN_0079", .code = 329 },
    .{ .name = "EDIABAS_RUN_0080", .code = 330 },
    .{ .name = "EDIABAS_RUN_0081", .code = 331 },
    .{ .name = "EDIABAS_RUN_0082", .code = 332 },
    .{ .name = "EDIABAS_RUN_0083", .code = 333 },
    .{ .name = "EDIABAS_RUN_0084", .code = 334 },
    .{ .name = "EDIABAS_RUN_0085", .code = 335 },
    .{ .name = "EDIABAS_RUN_0086", .code = 336 },
    .{ .name = "EDIABAS_RUN_0087", .code = 337 },
    .{ .name = "EDIABAS_RUN_0088", .code = 338 },
    .{ .name = "EDIABAS_RUN_0089", .code = 339 },
    .{ .name = "EDIABAS_RUN_0090", .code = 340 },
    .{ .name = "EDIABAS_RUN_0091", .code = 341 },
    .{ .name = "EDIABAS_RUN_0092", .code = 342 },
    .{ .name = "EDIABAS_RUN_0093", .code = 343 },
    .{ .name = "EDIABAS_RUN_0094", .code = 344 },
    .{ .name = "EDIABAS_RUN_0095", .code = 345 },
    .{ .name = "EDIABAS_RUN_0096", .code = 346 },
    .{ .name = "EDIABAS_RUN_0097", .code = 347 },
    .{ .name = "EDIABAS_RUN_0098", .code = 348 },
    .{ .name = "EDIABAS_RUN_0099", .code = 349 },
    .{ .name = "EDIABAS_RUN_LAST", .code = 349 },
    .{ .name = "EDIABAS_SEC_0000", .code = 350 },
    .{ .name = "EDIABAS_SEC_0001", .code = 351 },
    .{ .name = "EDIABAS_SEC_0002", .code = 352 },
    .{ .name = "EDIABAS_SEC_0003", .code = 353 },
    .{ .name = "EDIABAS_SEC_0004", .code = 354 },
    .{ .name = "EDIABAS_SEC_0005", .code = 355 },
    .{ .name = "EDIABAS_SEC_0006", .code = 356 },
    .{ .name = "EDIABAS_SEC_0007", .code = 357 },
    .{ .name = "EDIABAS_SEC_0008", .code = 358 },
    .{ .name = "EDIABAS_SEC_0009", .code = 359 },
    .{ .name = "EDIABAS_SEC_0010", .code = 360 },
    .{ .name = "EDIABAS_SEC_0011", .code = 361 },
    .{ .name = "EDIABAS_SEC_0012", .code = 362 },
    .{ .name = "EDIABAS_SEC_0013", .code = 363 },
    .{ .name = "EDIABAS_SEC_0014", .code = 364 },
    .{ .name = "EDIABAS_SEC_0015", .code = 365 },
    .{ .name = "EDIABAS_SEC_0016", .code = 366 },
    .{ .name = "EDIABAS_SEC_0017", .code = 367 },
    .{ .name = "EDIABAS_SEC_0018", .code = 368 },
    .{ .name = "EDIABAS_SEC_0019", .code = 369 },
    .{ .name = "EDIABAS_SEC_0020", .code = 370 },
    .{ .name = "EDIABAS_SEC_0021", .code = 371 },
    .{ .name = "EDIABAS_SEC_0022", .code = 372 },
    .{ .name = "EDIABAS_SEC_0023", .code = 373 },
    .{ .name = "EDIABAS_SEC_0024", .code = 374 },
    .{ .name = "EDIABAS_SEC_0025", .code = 375 },
    .{ .name = "EDIABAS_SEC_0026", .code = 376 },
    .{ .name = "EDIABAS_SEC_0027", .code = 377 },
    .{ .name = "EDIABAS_SEC_0028", .code = 378 },
    .{ .name = "EDIABAS_SEC_0029", .code = 379 },
    .{ .name = "EDIABAS_SEC_0030", .code = 380 },
    .{ .name = "EDIABAS_SEC_0031", .code = 381 },
    .{ .name = "EDIABAS_SEC_0032", .code = 382 },
    .{ .name = "EDIABAS_SEC_0033", .code = 383 },
    .{ .name = "EDIABAS_SEC_0034", .code = 384 },
    .{ .name = "EDIABAS_SEC_0035", .code = 385 },
    .{ .name = "EDIABAS_SEC_0036", .code = 386 },
    .{ .name = "EDIABAS_SEC_0037", .code = 387 },
    .{ .name = "EDIABAS_SEC_0038", .code = 388 },
    .{ .name = "EDIABAS_SEC_0039", .code = 389 },
    .{ .name = "EDIABAS_SEC_0040", .code = 390 },
    .{ .name = "EDIABAS_SEC_0041", .code = 391 },
    .{ .name = "EDIABAS_SEC_0042", .code = 392 },
    .{ .name = "EDIABAS_SEC_0043", .code = 393 },
    .{ .name = "EDIABAS_SEC_0044", .code = 394 },
    .{ .name = "EDIABAS_SEC_0045", .code = 395 },
    .{ .name = "EDIABAS_SEC_0046", .code = 396 },
    .{ .name = "EDIABAS_SEC_0047", .code = 397 },
    .{ .name = "EDIABAS_SEC_0048", .code = 398 },
    .{ .name = "EDIABAS_SEC_0049", .code = 399 },
    .{ .name = "EDIABAS_SEC_LAST", .code = 399 },
    .{ .name = "EDIABAS_ERROR_LAST", .code = 399 },
};

/// EdiabasNet.ErrorDescription (EdiabasNet.cs:1015): the text of code 10 + index.
const descriptions = [_][]const u8{
    "IFH-0000: INTERNAL ERROR",
    "IFH-0001: UART ERROR",
    "IFH-0002: NO RESPONSE FROM INTERFACE",
    "IFH-0003: DATATRANSMISSION TO INTERFACE DISTURBED",
    "IFH-0004: ERROR IN INTERFACE COMMAND",
    "IFH-0005: INTERNAL INTERFACE ERROR",
    "IFH-0006: COMMAND NOT ACCEPTED",
    "IFH-0007: WRONG UBATT",
    "IFH-0008: CONTROLUNIT CONNECTION ERROR",
    "IFH-0009: NO RESPONSE FROM CONTROLUNIT",
    "IFH-0010: DATATRANSMISSION TO CONTROLUNIT DISTURBED",
    "IFH-0011: UNKNOWN INTERFACE",
    "IFH-0012: BUFFER OVERFLOW",
    "IFH-0013: COMMAND NOT IMPLEMENTED",
    "IFH-0014: CONCEPT NOT IMPLEMENTED",
    "IFH-0015: UBATT ON/OFF ERROR",
    "IFH-0016: IGNITION ON/OFF ERROR",
    "IFH-0017: INTERFACE DEADLOCK ERROR",
    "IFH-0018: INITIALIZATION ERROR",
    "IFH-0019: DEVICE ACCESS ERROR",
    "IFH-0020: DRIVER ERROR",
    "IFH-0021: ILLEGAL PORT",
    "IFH-0022: DRIVER STATUS ERROR",
    "IFH-0023: INTERFACE STATUS ERROR",
    "IFH-0024: CANCEL FAILED",
    "IFH-0025: INTERFACE APPLICATION ERROR",
    "IFH-0026: SIMULATION ERROR",
    "IFH-0027: IFH NOT FOUND",
    "IFH-0028: ILLEGAL IFH VERSION",
    "IFH-0029: ACCESS DENIED",
    "IFH-0030: TASK COMMUNICATION ERROR",
    "IFH-0031: DATA OVERFLOW",
    "IFH-0032: IGNITION IS OFF",
    "IFH-0033",
    "IFH-0034: CONFIGURATION FILE NOT FOUND",
    "IFH-0035: CONFIGURATION ERROR",
    "IFH-0036: LOAD ERROR",
    "IFH-0037: LOW UBATT",
    "IFH-0038: INTERFACE COMMAND NOT IMPLEMENTED",
    "IFH-0039: EDIC USER INTERFACE NOT FOUND",
    "IFH-0040: ILLEGAL EDIC USER INTERFACE VERSION",
    "IFH-0041: ILLEGAL PARAMETERS",
    "IFH-0042: CARD INSTALLATION ERROR",
    "IFH-0043: COMMUNICATION TRACE ERROR",
    "IFH-0044: FLASH ERROR",
    "IFH-0045: RUNBOARD ERROR",
    "IFH-0046: EDIC API ACCESS ERROR",
    "IFH-0047: PLUGIN ERROR",
    "IFH-0048: PLUGIN FUNCTION ERROR",
    "IFH-0049: CSS DEVICE DETECTION ERROR",
    "BIP-0000: INTERNAL ERROR",
    "BIP-0001: OUT OF RANGE",
    "BIP-0002: IFH FUNCTION ERROR",
    "BIP-0003: OBJECT FILE ERROR",
    "BIP-0004: ILLEGAL OPCODE",
    "BIP-0005: STACK OVERFLOW",
    "BIP-0006: BEST FILE ERROR",
    "BIP-0007: DIVISION BY ZERO",
    "BIP-0008: BEST BREAK",
    "BIP-0009: BEST VERSION ERROR",
    "BIP-0010: CONSTANT DATA ACCESS ERROR",
    "BIP-0011: REAL ERROR",
    "BIP-0012: PLUG IN NOT FOUND",
    "BIP-0013: PLUG IN ERROR",
    "BIP-0014: PLUG IN VERSION ERROR",
    "BIP-0015: PLUG IN STACK ERROR",
    "BIP-0016: PLUG IN FUNCTION NOT FOUND",
    "BIP-0017: IFH CHANNEL ERROR",
    "BIP-0018: SYSTEM ERROR",
    "BIP-0019",
    "BIP-0020",
    "BIP-0021",
    "BIP-0022",
    "BIP-0023",
    "BIP-0024",
    "BIP-0025",
    "BIP-0026",
    "BIP-0027",
    "BIP-0028",
    "BIP-0029",
    "SYS-0000: INTERNAL ERROR",
    "SYS-0001: ILLEGAL FUNCTION",
    "SYS-0002: ECU OBJECT FILE NOT FOUND",
    "SYS-0003: ECU OBJECT FILE ERROR",
    "SYS-0004: ILLEGAL FORMAT OF ECU OBJECTFILE",
    "SYS-0005: OBJECT FILE NOT FOUND",
    "SYS-0006: GROUP OBJECT FILE ERROR",
    "SYS-0007: ILLEGAL FORMAT OF GROUP OBJECT FILE",
    "SYS-0008: JOB NOT FOUND",
    "SYS-0009: NO INITIALIZATION JOB",
    "SYS-0010: INITIALIZATION ERROR",
    "SYS-0011: NO IDENTIFICATIONJOB",
    "SYS-0012: IDENTIFICATION ERROR",
    "SYS-0013: UNEXPECTED RESULT",
    "SYS-0014: ILLEGAL FORMAT",
    "SYS-0015: TASK COMMUNICATION ERROR",
    "SYS-0016: ILLEGAL CONFIGURATION",
    "SYS-0017",
    "SYS-0018: END JOB ERROR",
    "SYS-0019: TIMER ERROR",
    "SYS-0020: BASE OBJECT FILE NOT FOUND",
    "SYS-0021: BASE OBJECT FILE ERROR",
    "SYS-0022: ILLEGAL FORMAT OF BASE OBJECT FILE",
    "SYS-0023: PASSWORD ERROR",
    "SYS-0024: ILLEGAL PASSWORD",
    "SYS-0025",
    "SYS-0026",
    "SYS-0027",
    "SYS-0028",
    "SYS-0029",
    "API-0000: INTERNAL ERROR",
    "API-0001: USER BREAK",
    "API-0002: MEMORY ALLOCATION ERROR",
    "API-0003: RESULT SETS OVERFLOW",
    "API-0004: RESULTS OVERFLOW",
    "API-0005: ILLEGAL RESULT FORMAT",
    "API-0006: ACCESS DENIED",
    "API-0007: INCORRECT CONFIGURATION FILE",
    "API-0008: TASK COMMUNICATION ERROR",
    "API-0009: EDIABAS NOT FOUND",
    "API-0010: ILLEGAL EDIABAS VERSION",
    "API-0011: ILLEGAL ECU PATH",
    "API-0012: SIGNAL SERVER NOT FOUND",
    "API-0013: INITIALIZATION ERROR",
    "API-0014: RESULT NOT FOUND",
    "API-0015: HOST COMMUNICATION ERROR",
    "API-0016: RESULT OVERFLOW",
    "API-0017: ARGUMENT OVERFLOW",
    "API-0018",
    "API-0019",
    "API-0020",
    "API-0021",
    "API-0022",
    "API-0023",
    "API-0024",
    "API-0025",
    "API-0026",
    "API-0027",
    "API-0028",
    "API-0029",
    "NET-0000: INTERNAL ERROR",
    "NET-0001: UNKNOWN ERROR",
    "NET-0002: ILLEGAL VERSION",
    "NET-0003: INITIALIZATION ERROR",
    "NET-0004: ILLEGAL CALL",
    "NET-0005: NO SUPPORT",
    "NET-0006: ACCESS DENIED",
    "NET-0007: SYSTEM ERROR",
    "NET-0008: NETWORK ERROR",
    "NET-0009: TIMEOUT",
    "NET-0010: BUFFER OVERFLOW",
    "NET-0011: ALREADY CONNECTED",
    "NET-0012: NO CONNECTION",
    "NET-0013: CONNECTION DISTURBED",
    "NET-0014: CONNECTION ABORTED",
    "NET-0015: HOST NOT FOUND",
    "NET-0016: HOST ERROR",
    "NET-0017: PROTOCOL NOT AVAILABLE",
    "NET-0018: UNKNOWN PROTOCOL",
    "NET-0019: UNKNOWN SERVICE",
    "NET-0020: UNKNOWN HOST",
    "NET-0021: SERVER NOT FOUND",
    "NET-0022: SECURITY ERROR",
    "NET-0023",
    "NET-0024",
    "NET-0025",
    "NET-0026",
    "NET-0027",
    "NET-0028",
    "NET-0029",
    "NET-0030",
    "NET-0031",
    "NET-0032",
    "NET-0033",
    "NET-0034",
    "NET-0035",
    "NET-0036",
    "NET-0037",
    "NET-0038",
    "NET-0039",
    "NET-0040",
    "NET-0041",
    "NET-0042",
    "NET-0043",
    "NET-0044",
    "NET-0045",
    "NET-0046",
    "NET-0047",
    "NET-0048",
    "NET-0049",
    "IFH-0050: ENTRY IN DYNAMIC CONFIGURATION NOT FOUND",
    "IFH-0051: INTERNAL DYNAMIC PROTOCOL ERROR",
    "IFH-0052: CONCEPT NOT AVALIABLE",
    "IFH-0053: ILLEGAL CONCEPT ID",
    "IFH-0054: ILLEGAL FUNCTION PARAMETER",
    "IFH-0055: CANNOT LOAD PROTOCOL TABLES",
    "IFH-0056: ILLEGAL CHANNEL",
    "IFH-0057: ERROR READ DIGITAL INPUTS",
    "IFH-0058: ERROR SET DIGITAL OUTPUTS",
    "IFH-0059: ERROR READ ANALOG INPUTS",
    "IFH-0060: RESUME AFTER SUSPEND STATE",
    "IFH-0061: INVALID ECU PARAMETERS FORMAT",
    "IFH-0062: BAD ECU PARAMETERS BUFFER",
    "IFH-0063: INVALID BUS CONFIGURATION",
    "IFH-0064: INVALID CONNECTION SETTINGS",
    "IFH-0065: FIRMWARE UPDATE ERROR",
    "IFH-0066: CHANNEL ERROR",
    "IFH-0067: ECU RESPONSE PENDING",
    "IFH-0068: TESTER ADDRESS ERROR",
    "IFH-0069: GATEWAY ERROR",
    "IFH-0070: SYSTEM ERROR",
    "IFH-0071: TELEGRAM FORMAT ERROR",
    "IFH-0072: ECU ACCESS COLLISION",
    "IFH-0073: PROXY ERROR",
    "IFH-0074: UDS COMMUNICATION ERROR",
    "IFH-0075",
    "IFH-0076",
    "IFH-0077",
    "IFH-0078",
    "IFH-0079",
    "IFH-0080",
    "IFH-0081",
    "IFH-0082",
    "IFH-0083",
    "IFH-0084",
    "IFH-0085",
    "IFH-0086",
    "IFH-0087",
    "IFH-0088",
    "IFH-0089",
    "IFH-0090",
    "IFH-0091",
    "IFH-0092",
    "IFH-0093",
    "IFH-0094",
    "IFH-0095",
    "IFH-0096",
    "IFH-0097",
    "IFH-0098",
    "IFH-0099",
    "RUN-0000",
    "RUN-0001",
    "RUN-0002",
    "RUN-0003",
    "RUN-0004",
    "RUN-0005",
    "RUN-0006",
    "RUN-0007",
    "RUN-0008",
    "RUN-0009",
    "RUN-0010",
    "RUN-0011",
    "RUN-0012",
    "RUN-0013",
    "RUN-0014",
    "RUN-0015",
    "RUN-0016",
    "RUN-0017",
    "RUN-0018",
    "RUN-0019",
    "RUN-0020",
    "RUN-0021",
    "RUN-0022",
    "RUN-0023",
    "RUN-0024",
    "RUN-0025",
    "RUN-0026",
    "RUN-0027",
    "RUN-0028",
    "RUN-0029",
    "RUN-0030",
    "RUN-0031",
    "RUN-0032",
    "RUN-0033",
    "RUN-0034",
    "RUN-0035",
    "RUN-0036",
    "RUN-0037",
    "RUN-0038",
    "RUN-0039",
    "RUN-0040",
    "RUN-0041",
    "RUN-0042",
    "RUN-0043",
    "RUN-0044",
    "RUN-0045",
    "RUN-0046",
    "RUN-0047",
    "RUN-0048",
    "RUN-0049",
    "RUN-0050",
    "RUN-0051",
    "RUN-0052",
    "RUN-0053",
    "RUN-0054",
    "RUN-0055",
    "RUN-0056",
    "RUN-0057",
    "RUN-0058",
    "RUN-0059",
    "RUN-0060",
    "RUN-0061",
    "RUN-0062",
    "RUN-0063",
    "RUN-0064",
    "RUN-0065",
    "RUN-0066",
    "RUN-0067",
    "RUN-0068",
    "RUN-0069",
    "RUN-0070",
    "RUN-0071",
    "RUN-0072",
    "RUN-0073",
    "RUN-0074",
    "RUN-0075",
    "RUN-0076",
    "RUN-0077",
    "RUN-0078",
    "RUN-0079",
    "RUN-0080",
    "RUN-0081",
    "RUN-0082",
    "RUN-0083",
    "RUN-0084",
    "RUN-0085",
    "RUN-0086",
    "RUN-0087",
    "RUN-0088",
    "RUN-0089",
    "RUN-0090",
    "RUN-0091",
    "RUN-0092",
    "RUN-0093",
    "RUN-0094",
    "RUN-0095",
    "RUN-0096",
    "RUN-0097",
    "RUN-0098",
    "RUN-0099",
    "SEC-0000: INTERNAL ERROR",
    "SEC-0001: UNKNOWN CERTIFICATE",
    "SEC-0002: CERTIFICATE VERIFICATION ERROR",
    "SEC-0003: OWNERSHIP VERIFICATION ERROR",
    "SEC-0004: VERSION ERROR",
    "SEC-0005: SYSTEM ERROR",
    "SEC-0006: ACCESS ERROR",
    "SEC-0007: UNKNOWN ERROR",
    "SEC-0008: FILE OR PATH NOT FOUND",
    "SEC-0009: INITIALIZATION ERROR",
    "SEC-0010: SERVICE NOT SUPPORTED",
    "SEC-0011: SUB FUNCTION NOT SUPPORTED",
    "SEC-0012: MESSAGE LENGTH OR FORMAT ERROR",
    "SEC-0013: CONDITIONS ERROR",
    "SEC-0014: REQUEST SEQUENCE ERROR",
    "SEC-0015: CERTIFICATE TIME PERIOD ERROR",
    "SEC-0016: CERTIFICATE SIGNATURE ERROR",
    "SEC-0017: CERTIFICATE CHAIN OF TRUST ERROR",
    "SEC-0018: CERTIFICATE TYPE ERROR",
    "SEC-0019: CERTIFICATE FORMAT ERROR",
    "SEC-0020: CERTIFICATE CONTENT ERROR",
    "SEC-0021: CERTIFICATE SCOPE ERROR",
    "SEC-0022: CERTIFICATE REVOKE ERROR",
    "SEC-0023: OWNERSHIP VERIFICATION ERROR",
    "SEC-0024: CHALLENGE CALCULATION ERROR",
    "SEC-0025: SETTING ACCESS RIGHTS ERROR",
    "SEC-0026: SESSION KEY ERROR",
    "SEC-0027: CONFIGURATION DATA ERROR",
    "SEC-0028: DEAUTHENTICATION ERROR",
    "SEC-0029",
    "SEC-0030: UNKNOWN PROTOCOL",
    "SEC-0031: PROTOCOL NOT SUPPORTED",
    "SEC-0032: PROTOCOL ERROR",
    "SEC-0033: CIPHER NOT SUPPORTED",
    "SEC-0034: CERTIFICATE ERROR",
    "SEC-0035: CERTIFICATE EXPIRED",
    "SEC-0036: CERTIFICATE LOOKUP ERROR",
    "SEC-0037: KEY ERROR",
    "SEC-0038: KEY NOT FOUND",
    "SEC-0039: SESSION ERROR",
    "SEC-0040: PENDING ERROR",
    "SEC-0041: COMMUNICATION ERROR",
    "SEC-0042: DIGEST ERROR",
    "SEC-0043: SIGN ERROR",
    "SEC-0044: SIGN VERIFICATION ERROR",
    "SEC-0045: BIG NUM ERROR",
    "SEC-0046: CONTAINER ERROR",
    "SEC-0047: BACKEND ERROR",
    "SEC-0048: TIMEOUT ERROR",
    "SEC-0049: AUTHENTICATION LOST",
};

// Tests: every table entry against policy/cases/golden/numeric-cases.json, both ways.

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

/// A JSON number that is an integer, strictly.
const Num = struct {
    n: u32,

    pub fn jsonParse(arena: std.mem.Allocator, source: anytype, options: std.json.ParseOptions) !Num {
        if (try source.peekNextTokenType() != .number) return error.UnexpectedToken;
        const digits = switch (try source.nextAllocMax(arena, .alloc_always, options.max_value_len.?)) {
            .allocated_number => |d| d,
            else => return error.UnexpectedToken,
        };
        if (!std.json.isNumberFormattedLikeAnInteger(digits)) return error.InvalidNumber;
        return .{ .n = try std.fmt.parseInt(u32, digits, 10) };
    }
};

const Golden = struct {
    errorTexts: []const struct { code: Num, name: Str, text: Str },
    errorNames: []const struct { code: Num, name: Str },
    trapBits: []const struct { name: Str, bit: Num },
};

fn golden(arena: std.mem.Allocator) !Golden {
    return std.json.parseFromSliceLeaky(Golden, arena, @embedFile("numeric_cases"), .{ .ignore_unknown_fields = true });
}

test "every error name, text and trap bit is the golden file's" {
    var arena = std.heap.ArenaAllocator.init(testing.allocator);
    defer arena.deinit();
    const g = try golden(arena.allocator());
    try testing.expectEqual(400, g.errorTexts.len);
    try testing.expectEqual(391, g.errorNames.len);
    try testing.expectEqual(23, g.trapBits.len);

    // errorTexts: every member, by name, has its number and its text; no member is missing.
    for (g.errorTexts) |c| {
        const code = fromName(c.name.s) orelse {
            std.debug.print("no member {s}\n", .{c.name.s});
            return error.TestUnexpectedResult;
        };
        try testing.expectEqual(c.code.n, @intFromEnum(code));
        testing.expectEqualStrings(c.text.s, text(code)) catch |e| {
            std.debug.print("text of {s}\n", .{c.name.s});
            return e;
        };
    }
    // And no member the golden file lacks.
    for (members) |m| {
        var found = false;
        for (g.errorTexts) |c| found = found or std.mem.eql(u8, c.name.s, m.name);
        if (!found) std.debug.print("extra member {s}\n", .{m.name});
        try testing.expect(found);
    }
    try testing.expectEqual(g.errorTexts.len, members.len);

    // errorNames: every number's ToString, and no number with a name the golden file lacks.
    for (g.errorNames) |c| {
        const code: Code = @enumFromInt(c.code.n);
        testing.expectEqualStrings(c.name.s, name(code) orelse "(null)") catch |e| {
            std.debug.print("name of {d}\n", .{c.code.n});
            return e;
        };
        try testing.expectEqual(code, fromName(name(code).?).?);
    }
    var named: usize = 0;
    var n: u32 = 0;
    while (n < 1000) : (n += 1) {
        if (name(@enumFromInt(n)) != null) named += 1;
    }
    try testing.expectEqual(g.errorNames.len, named);
    // A number with no member has no name and no text.
    try testing.expectEqual(null, name(@enumFromInt(5)));
    try testing.expectEqualStrings("", text(@enumFromInt(5)));
    try testing.expectEqualStrings("", text(@enumFromInt(400)));
    try testing.expectEqual(null, fromName("EDIABAS_NOPE"));

    // trapBits: every entry, and every other code's bit is 0.
    var with_bit: usize = 0;
    for (g.trapBits) |c| {
        const code = fromName(c.name.s) orelse return error.TestUnexpectedResult;
        try testing.expectEqual(c.bit.n, trapBit(code));
        // And back: the one error the bit has (OpEerr).
        try testing.expectEqual(code, trapCode(@intCast(c.bit.n)).?);
    }
    for ([_]i32{ -1, 0, 1, 3, 30, 31, 32, 0x40000000 }) |b| try testing.expectEqual(null, trapCode(b));
    for (members) |m| {
        if (trapBit(@enumFromInt(m.code)) != 0) with_bit += 1;
    }
    try testing.expectEqual(g.trapBits.len, with_bit);

    // The constants are the members of the same name.
    inline for (@typeInfo(@This()).@"struct".decls) |d| {
        if (@TypeOf(@field(@This(), d.name)) == Code) {
            var upper_buf: [32]u8 = undefined;
            const full = try std.fmt.bufPrint(&upper_buf, "EDIABAS_{s}", .{d.name});
            for (full) |*c| c.* = std.ascii.toUpper(c.*);
            try testing.expectEqual(fromName(full).?, @field(@This(), d.name));
        }
    }
}
