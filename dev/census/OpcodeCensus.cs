using System.Collections;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;

namespace Census;

public sealed record OpcodeReport(
    IReadOnlyDictionary<string, int> MnemonicCounts,
    IReadOnlyList<(string File, string Mnemonic)> Unimplemented,
    IReadOnlyList<(string File, string Error)> Errors);

/// Disassembles every SGBD with upstream's BESTDIS (linked unmodified, called by reflection)
/// and counts the opcodes, flagging the ones EdiabasLib does not implement.
public static partial class OpcodeCensus
{
    /// The bytes EdiabasLib's opcode table has no handler for (EdiabasNet.cs, ", null)"), named
    /// as BESTDIS's own opcode table names them.
    static readonly byte[] UnimplementedBytes =
        { 0x0C, 0x0D, 0x6F, 0x70, 0x78, 0x84, 0x85, 0x86, 0x8D, 0xA0, 0xAF, 0xB0, 0xB1, 0xB2, 0xB3, 0xB4 };

    static readonly Type Bestdis = typeof(BESTDIS.Program);

    public static IReadOnlyDictionary<byte, string> UnimplementedOpcodes { get; } = BuildUnimplemented();

    static IReadOnlyDictionary<byte, string> BuildUnimplemented()
    {
        RegisterEncodings();
        var list = (IEnumerable)Bestdis.GetField("ocList", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
        var table = new Dictionary<byte, string>();
        foreach (var oc in list)
        {
            var t = oc.GetType();
            var code = (byte)t.GetField("oc")!.GetValue(oc)!;
            var name = (string)t.GetField("pneumonic")!.GetValue(oc)!;
            // BESTDIS lists 0x0E and 0x0F twice; its disassembler uses the first entry.
            if (Array.IndexOf(UnimplementedBytes, code) >= 0 && !table.ContainsKey(code))
                table[code] = name;
        }
        return table;
    }

    public static OpcodeReport Run(string ecuPath)
    {
        RegisterEncodings();
        var unimplementedNames = new HashSet<string>(UnimplementedOpcodes.Values, StringComparer.Ordinal);
        var counts = new SortedDictionary<string, int>(StringComparer.Ordinal);
        var unimplemented = new List<(string, string)>();
        var errors = new List<(string, string)>();

        foreach (var path in SgbdFiles.Find(ecuPath, ".prg", ".grp"))
        {
            var file = Path.GetFileName(path);
            string text;
            try { text = Disassemble(path); }
            catch (Exception ex) { errors.Add((file, Messages(ex))); continue; }

            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var mnemonic in Mnemonics(text))
            {
                counts[mnemonic] = counts.TryGetValue(mnemonic, out var n) ? n + 1 : 1;
                if (unimplementedNames.Contains(mnemonic) && seen.Add(mnemonic))
                    unimplemented.Add((file, mnemonic));
            }
        }
        return new OpcodeReport(counts, unimplemented, errors);
    }

    /// BESTDIS's listing (Listing.Text: layout-checked, made in a temporary folder) as text.
    static string Disassemble(string sgbd) => Encoding.GetEncoding(1252).GetString(Listing.Text(sgbd));

    // Internal: the DS2 census matches a job's mnemonics the same way (ruling P10-F14).
    // disassembleJob writes each instruction as 20 spaces then the line, or, at a jump
    // target, "__XXXXXXXX: " plus 8 spaces then the line. Nothing else BESTDIS writes starts
    // that way: job names end in '#', comments start with ';', tables with TBEG/HEAD/LINE/TEND.
    [GeneratedRegex(@"^(?: {20}|__[0-9A-F]{8}: {8})([a-z0-9_]+)", RegexOptions.Multiline)]
    internal static partial Regex InstructionLine();

    internal static IEnumerable<string> Mnemonics(string text) =>
        InstructionLine().Matches(text).Select(m => m.Groups[1].Value);

    static void RegisterEncodings() => Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);

    static string Messages(Exception ex) => Listing.Messages(ex);
}
