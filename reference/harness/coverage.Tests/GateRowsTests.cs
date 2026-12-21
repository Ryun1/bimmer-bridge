using System.Text.Json;
using System.Text.RegularExpressions;

namespace Coverage.Tests;

/// `gate-screen --rows` on the gate fixtures (ediabasd/src/testing/fixtures.zig: fix_gate.prg, a
/// BMW-FAST SGBD; fix_gate_dcan.prg, the same jobs on D-CAN; fix_gate_grp.grp, a group whose
/// identification sends; fix_gate_grp_dcan.grp, a group whose identification sends, then sets
/// D-CAN and sends again; fix_gate_sends.prg, whose INITIALISIERUNG sends; fix_gate_trap.prg, whose
/// INITIALISIERUNG masks IFH-0041 and sets DS2): the rows the .NET engine gives, policy/cases/golden/gate-rows.jsonl, which
/// `ediabasd-run gate-screen` is held to.
public sealed class GateRowsTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("gate-rows-").FullName;

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch (IOException) { }
    }

    static readonly string[] GateFiles = ["fix_gate.prg", "fix_gate_dcan.prg", "fix_gate_grp.grp", "fix_gate_grp_dcan.grp", "fix_gate_sends.prg", "fix_gate_trap.prg"];

    /// The rows gate-screen writes for the two gate fixtures of `ecu`; it must exit 0.
    string Rows(string ecu, string name)
    {
        var rows = Path.Combine(_dir, name + ".jsonl");
        var report = Path.Combine(_dir, name + ".json");
        var output = new StringWriter();
        var err = new StringWriter();
        var (oldOut, oldErr) = (Console.Out, Console.Error);
        Console.SetOut(output);
        Console.SetError(err);
        int code;
        try
        {
            code = GateScreen.Program.Main(["--ecu", ecu, "--out", report, "--rows", rows, "fix_gate", "fix_gate_dcan", "fix_gate_grp", "fix_gate_grp_dcan", "fix_gate_sends", "fix_gate_trap"]);
        }
        finally
        {
            Console.SetOut(oldOut);
            Console.SetError(oldErr);
        }

        Assert.True(code == 0, $"exit {code}: {err}");
        return File.ReadAllText(rows);
    }

    [Fact]
    public void Rows_of_the_gate_fixtures_are_what_the_tool_gives()
    {
        var fromBuild = Rows(Golden.FixtureEcu(), "build");
        var lines = fromBuild.Split('\n', StringSplitOptions.RemoveEmptyEntries);
        // The policy's version, then per SGBD <init>, IDENT, STATUS_GESPERRT and STATUS_LEER
        // (STATUS_KANAL takes an argument and FS_LOESCHEN is refused by name, so neither runs),
        // then per group its <ident> alone, then fix_gate_sends' and fix_gate_trap's <init> alone: an
        // INITIALISIERUNG that sends first, or whose concept the gate refuses, ends the SGBD's screen
        // (final review B, Minor 4: the branch ediabasd-run gate-screen had no reference row for).
        Assert.Equal(13, lines.Length);
        Assert.Equal("{\"policyVersion\":" + EdiabasAgent.Core.JobPolicy.Embedded.Version + "}", lines[0]);
        var rows = lines.Skip(1).Select(l => JsonDocument.Parse(l).RootElement).ToList();
        Assert.Equal(
            ["fix_gate <init>", "fix_gate IDENT", "fix_gate STATUS_GESPERRT", "fix_gate STATUS_LEER",
             "fix_gate_dcan <init>", "fix_gate_dcan IDENT", "fix_gate_dcan STATUS_GESPERRT", "fix_gate_dcan STATUS_LEER",
             "fix_gate_grp <ident>", "fix_gate_grp_dcan <ident>", "fix_gate_sends <init>", "fix_gate_trap <init>"],
            rows.Select(r => r.GetProperty("sgbd").GetString() + " " + r.GetProperty("job").GetString()));
        var ident = rows[1];
        Assert.Equal("let_through", ident.GetProperty("outcome").GetString());
        Assert.Equal("8212F11A801F", ident.GetProperty("frame").GetString());
        Assert.Equal("1A", ident.GetProperty("service").GetString());
        var write = rows[2];
        Assert.Equal("refused", write.GetProperty("outcome").GetString());
        Assert.Equal("14", write.GetProperty("service").GetString());
        Assert.Equal(JsonValueKind.String, write.GetProperty("refusal").ValueKind);
        Assert.Equal("nothing_sent", rows[3].GetProperty("outcome").GetString());
        Assert.Equal(JsonValueKind.Null, rows[3].GetProperty("error").ValueKind);
        // Both groups' identification sends the ident request first, and the empty recording
        // fails it (fix_gate_grp_dcan's after its D-CAN send too).
        foreach (var group in rows.Skip(8).Take(2))
        {
            Assert.Equal("let_through", group.GetProperty("outcome").GetString());
            Assert.Equal("8212F11A801F", group.GetProperty("frame").GetString());
            Assert.Equal("EDIABAS_IFH_0003", group.GetProperty("error").GetString());
        }

        // The same rows from another folder: nothing in them depends on where the Ecu folder is.
        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), GateFiles);
        Assert.Equal(fromBuild, Rows(copy, "copy"));

        Golden.Check("gate-rows.jsonl", fromBuild);
    }

    [Fact]
    public void An_output_inside_the_Ecu_folder_is_refused_before_anything_is_written()
    {
        // Final review C, Minor 2: as ediabasd-run gate-screen refuses FILE inside DIR and coverage
        // run every output there (R-outreal, P4-R15): --out, --rows and --refused, by the real path
        // each has or will have (links resolved, ASCII case folded); exit 2, nothing written.
        var ecu = Golden.CopyEcu(_dir, Golden.FixtureEcu(), GateFiles);
        var sgbd = Path.Combine(ecu, "fix_gate.prg");
        var bytes = File.ReadAllBytes(sgbd);
        var outside = Path.Combine(_dir, "report.json");
        var link = Path.Combine(_dir, "link.jsonl");
        File.CreateSymbolicLink(link, sgbd);
        var before = Directory.GetFileSystemEntries(ecu).Order().ToList();
        var cases = new (string Flag, string[] Args)[]
        {
            ("--out", ["--out", Path.Combine(ecu, "report.json")]),
            ("--out", ["--out", sgbd]),
            ("--out", ["--out", link]),
            ("--rows", ["--out", outside, "--rows", Path.Combine(ecu, "rows.jsonl")]),
            ("--rows", ["--out", outside, "--rows", link]),
            ("--refused", ["--out", outside, "--refused", Path.Combine(ecu, "refused.json")]),
        };
        foreach (var (flag, args) in cases)
        {
            var err = new StringWriter();
            var (oldOut, oldErr) = (Console.Out, Console.Error);
            Console.SetOut(new StringWriter());
            Console.SetError(err);
            int code;
            try
            {
                code = GateScreen.Program.Main(["--ecu", ecu, .. args, "fix_gate"]);
            }
            finally
            {
                Console.SetOut(oldOut);
                Console.SetError(oldErr);
            }

            Assert.True(code == 2, $"{string.Join(' ', args)}: exit {code}: {err}");
            Assert.StartsWith($"gate-screen: {flag} must be outside the Ecu folder it reads: ", err.ToString());
            Assert.False(File.Exists(outside));
        }

        Assert.Equal(before, Directory.GetFileSystemEntries(ecu).Order().ToList());
        Assert.Equal(bytes, File.ReadAllBytes(sgbd));
    }

    [Fact]
    public void Rows_hold_no_exception_text_and_no_path()
    {
        var copy = Golden.CopyEcu(_dir, Golden.FixtureEcu(), GateFiles);
        var text = Rows(copy, "rows");
        Assert.DoesNotContain(_dir, text);
        Assert.DoesNotContain("Exception", text);
        Assert.DoesNotContain("/", text);
        var fields = new[] { "sgbd", "job", "outcome", "frame", "service", "refusal", "error" };
        foreach (var line in text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Skip(1))
        {
            var row = JsonDocument.Parse(line).RootElement;
            Assert.Equal(fields, row.EnumerateObject().Select(p => p.Name));
            var error = row.GetProperty("error");
            if (error.ValueKind == JsonValueKind.Null) continue;
            Assert.Matches(new Regex("^(EDIABAS_[A-Z]+_[0-9]{4}|failed)$"), error.GetString()!);
        }
    }
}
