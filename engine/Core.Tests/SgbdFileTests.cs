using System.Text;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>Writes a small SGBD file in the layout <see cref="SgbdFile"/> reads.</summary>
public sealed class SgbdBuilder
{
    private readonly List<(string Name, byte[]? Code, string? Of)> _jobs = [];
    private readonly List<(string Name, string[][] Cells)> _tables = [];
    private readonly StringBuilder _info = new();
    private bool _noInfo;

    public SgbdBuilder Info(string text)
    {
        _info.Append(text);
        return this;
    }

    public SgbdBuilder Job(string name, string description = "", byte[]? code = null)
    {
        _jobs.Add((name, code, null));
        _info.Append("JOBNAME:").Append(name).Append('\n').Append(description);
        return this;
    }

    /// <summary>A job in the job table that the info section does not describe.</summary>
    public SgbdBuilder BareJob(string name)
    {
        _jobs.Add((name, null, null));
        return this;
    }

    /// <summary>A job in the job table with the same code offset as <paramref name="of"/>.</summary>
    public SgbdBuilder Alias(string name, string of)
    {
        _jobs.Add((name, null, of));
        return this;
    }

    /// <summary>No info section: the header's info offset is -1, as in upstream's test files.</summary>
    public SgbdBuilder NoInfo()
    {
        _noInfo = true;
        return this;
    }

    public SgbdBuilder Table(string name, params string[][] headerThenRows)
    {
        _tables.Add((name, headerThenRows));
        return this;
    }

    public byte[] Build()
    {
        var body = new List<byte>();
        void Xor(IEnumerable<byte> bytes) => body.AddRange(bytes.Select(b => (byte)(b ^ SgbdFile.Xor)));
        void XorInt(int v) => Xor(BitConverter.GetBytes(v));
        void PlainInt(int v) => body.AddRange(BitConverter.GetBytes(v));
        void XorName(string n) => Xor(Encoding.Latin1.GetBytes(n.PadRight(0x40, '\0')));
        int Here() => SgbdFile.PlainHeader + body.Count;

        // Job code: each job's bytes (one zero byte when none are given), then the job table, so
        // the last job's code runs to the job table.
        var codeOffsets = new Dictionary<string, int>();
        foreach (var (name, code, of) in _jobs)
        {
            if (of is not null)
            {
                continue;
            }

            codeOffsets[name] = Here();
            Xor(code ?? [0]);
        }

        var jobTableAt = Here();
        PlainInt(_jobs.Count);
        foreach (var (name, _, of) in _jobs)
        {
            XorName(name);
            XorInt(codeOffsets[of ?? name]);
        }

        // Table cells, then the table index.
        var cellOffsets = new List<int>();
        foreach (var (_, cells) in _tables)
        {
            cellOffsets.Add(Here());
            foreach (var cell in cells.SelectMany(r => r))
            {
                Xor(Encoding.Latin1.GetBytes(cell + "\0"));
            }
        }

        var tableIndexAt = Here();
        XorInt(_tables.Count);
        for (var i = 0; i < _tables.Count; i++)
        {
            XorName(_tables[i].Name);
            XorInt(cellOffsets[i]);
            XorInt(0);
            XorInt(_tables[i].Cells[0].Length);
            XorInt(_tables[i].Cells.Length - 1);
        }

        var infoAt = -1;
        if (!_noInfo)
        {
            infoAt = Here();
            var info = Encoding.Latin1.GetBytes(_info.ToString());
            PlainInt(info.Length);
            Xor(info);
        }

        var header = new byte[SgbdFile.PlainHeader];
        Encoding.ASCII.GetBytes(SgbdFile.Magic).CopyTo(header, 0);
        BitConverter.GetBytes(tableIndexAt).CopyTo(header, 0x84);
        BitConverter.GetBytes(jobTableAt).CopyTo(header, 0x88);
        BitConverter.GetBytes(infoAt).CopyTo(header, 0x90);
        return [.. header, .. body];
    }
}

public class SgbdFileTests
{
    private static readonly byte[] Sample = new SgbdBuilder()
        .Info("ECU:ME9.2.2 TUE fuer NG-Motoren \nREVISION:5.003\n")
        .Job("INFO", "JOBCOMMENT:Information SGBD\nRESULT:ECU\nRESULTTYPE:string\nRESULTCOMMENT:Steuergerät im Klartext\n")
        .Job(
            "FS_LESEN_DETAIL",
            "JOBCOMMENT:Fehlerspeicher lesen (ein Fehler / alle Details)\nJOBCOMMENT:\nJOBCOMMENT:KWP2000: $17\n" +
            "ARG:F_CODE\nARGTYPE:int\nARGCOMMENT:gewaehlter Fehlercode\n" +
            "RESULT:F_UW_ANZ\nRESULTTYPE:int\nRESULTCOMMENT:Anzahl der Umweltbedingungen\nRESULTCOMMENT:\nRESULTCOMMENT:(long) F_UWi_NR\n" +
            "RESULT:JOB_STATUS\nRESULTTYPE:string\n")
        .BareJob("STEUERN_X")
        .Table("FORTTEXTE", ["ORT", "ORTTEXT"], ["0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung"], ["0xFFFF", "unbekannter Fehlerort"])
        .Table("LEER", ["A"])
        .Build();

    [Fact]
    public void ReadsTheFileLinesJobsArgumentsAndResults()
    {
        var f = SgbdFile.Parse(Sample);

        Assert.Equal("ME9.2.2 TUE fuer NG-Motoren ", f.InfoValue("ecu"));
        Assert.Equal("5.003", f.InfoValue("REVISION"));
        Assert.Equal(["INFO", "FS_LESEN_DETAIL", "STEUERN_X"], f.Jobs.Select(j => j.Name));

        var d = f.Job("fs_lesen_detail")!;
        Assert.Equal(["Fehlerspeicher lesen (ein Fehler / alle Details)", "KWP2000: $17"], d.Comment);
        var arg = Assert.Single(d.Arguments);
        Assert.Equal(("F_CODE", "int"), (arg.Name, arg.Type));
        Assert.Equal(["gewaehlter Fehlercode"], arg.Comment);
        Assert.Equal(["F_UW_ANZ", "JOB_STATUS"], d.Results.Select(r => r.Name));
        Assert.Equal(["Anzahl der Umweltbedingungen", "(long) F_UWi_NR"], d.Results[0].Comment);
        Assert.Empty(d.Results[1].Comment);
        Assert.Equal("Steuergerät im Klartext", f.Job("INFO")!.Results[0].Comment[0]);
    }

    [Fact]
    public void JobCode_RunsToTheNextJobsOffset()
    {
        byte[] a = [1, 2, 3], b = [4, 5], c = [6, 7, 8, 9];
        var f = SgbdFile.Parse(new SgbdBuilder()
            .Job("A", code: a)
            .Job("B", code: b)
            .Alias("A2", "A")
            .Job("C", code: c)
            .Build());

        Assert.Equal(a, f.JobCode("A"));
        Assert.Equal(b, f.JobCode("b"));
        Assert.Equal(a, f.JobCode("A2"));
        Assert.Equal(c, f.JobCode("C"));
        Assert.Empty(f.JobCode("NOPE"));
    }

    [Theory]
    [InlineData(0)]
    [InlineData(-5)]
    [InlineData(0x7FFFFFF0)]
    public void AJobOffsetOutsideTheCodeRegion_IsNotAnSgbdFile(int offset)
    {
        var data = new SgbdBuilder().Job("A").Job("B").Build();
        var at = BitConverter.ToInt32(data, 0x88);
        var field = at + 4 + 0x44 + 0x40;
        for (var i = 0; i < 4; i++)
        {
            data[field + i] = (byte)(BitConverter.GetBytes(offset)[i] ^ SgbdFile.Xor);
        }

        Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(data));
    }

    [Fact]
    public void AJobWithoutADescriptionHasNone()
    {
        var j = SgbdFile.Parse(Sample).Job("STEUERN_X")!;
        Assert.Empty(j.Comment);
        Assert.Empty(j.Arguments);
        Assert.Empty(j.Results);
    }

    [Fact]
    public void ReadsTables()
    {
        var f = SgbdFile.Parse(Sample);
        Assert.Equal(["FORTTEXTE", "LEER"], f.TableNames);

        var t = f.Table("forttexte")!;
        Assert.Equal(["ORT", "ORTTEXT"], t.Columns);
        Assert.Equal(2, t.Rows.Count);
        Assert.Equal(["0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung"], t.Rows[0]);
        Assert.Empty(f.Table("LEER")!.Rows);
        Assert.Null(f.Table("NONE"));
    }

    [Fact]
    public void NotAnSgbdFile_IsRefused()
    {
        Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(new byte[10]));
        Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(new byte[0x200]));
    }

    [Theory]
    [InlineData(0x84)]
    [InlineData(0x88)]
    [InlineData(0x90)]
    public void AnOffsetOutsideTheFile_IsRefused(int field)
    {
        var bytes = (byte[])Sample.Clone();
        BitConverter.GetBytes(bytes.Length + 100).CopyTo(bytes, field);
        Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(bytes));
    }

    [Fact]
    public void AJobCountThatDoesNotFit_IsRefused()
    {
        var bytes = (byte[])Sample.Clone();
        var at = BitConverter.ToInt32(bytes, 0x88);
        BitConverter.GetBytes(1_000_000).CopyTo(bytes, at);
        Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(bytes));
    }

    [Fact]
    public void AJobNameThatIsNotAName_IsRefused()
    {
        var bytes = (byte[])Sample.Clone();
        var at = BitConverter.ToInt32(bytes, 0x88) + 4;
        bytes[at] = (byte)('/' ^ SgbdFile.Xor);
        Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(bytes));
    }

    [Fact]
    public void ATableRunningPastTheEnd_IsRefusedWhenRead()
    {
        var bytes = new SgbdBuilder().Job("INFO").Table("T", ["A"], ["x"]).Build();
        var at = BitConverter.ToInt32(bytes, 0x84) + 4 + 0x40 + 12;
        BitConverter.GetBytes(1_000_000 ^ unchecked((int)0xF7F7F7F7)).CopyTo(bytes, at);
        var f = SgbdFile.Parse(bytes);
        Assert.Throws<SgbdFormatException>(() => f.Table("T"));
    }

    [Fact]
    public void ANegativeInfoOffset_IsAFileWithNoInfoSection()
    {
        var f = SgbdFile.Parse(new SgbdBuilder()
            .Info("ECU:X\n")
            .Job("A", "JOBCOMMENT:a\nARG:N\n")
            .BareJob("B")
            .Table("T", ["C"], ["v"])
            .NoInfo()
            .Build());

        Assert.Empty(f.Info);
        Assert.Equal(["A", "B"], f.Jobs.Select(j => j.Name));
        Assert.All(f.Jobs, j =>
        {
            Assert.Empty(j.Comment);
            Assert.Empty(j.Arguments);
            Assert.Empty(j.Results);
        });
        Assert.Equal(["v"], f.Table("T")!.Rows[0]);
    }

    [Theory]
    [InlineData(0x40)]
    [InlineData(0x7F)]
    public void AnInfoOffsetInsideTheHeader_IsStillRefused(int offset)
    {
        var bytes = (byte[])Sample.Clone();
        BitConverter.GetBytes(offset).CopyTo(bytes, 0x90);
        var e = Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(bytes));
        Assert.Equal($"the info section offset {offset} is outside the file", e.Message);
    }

    [Fact]
    public void ATableWithNoColumnsAndHugelyManyRows_IsRefused()
    {
        var bytes = new SgbdBuilder().Job("INFO").Table("T", ["A"], ["x"]).Build();
        var e = BitConverter.ToInt32(bytes, 0x84) + 4 + 0x40;
        BitConverter.GetBytes(0 ^ unchecked((int)0xF7F7F7F7)).CopyTo(bytes, e + 8);
        BitConverter.GetBytes(0x7FFFFFFF ^ unchecked((int)0xF7F7F7F7)).CopyTo(bytes, e + 12);
        var ex = Assert.Throws<SgbdFormatException>(() => SgbdFile.Parse(bytes));
        Assert.Equal("table index entry 0 is not a table", ex.Message);
    }

    /// <summary>
    /// Real files, when copies are at hand (they cannot be committed): set SGBD_DIR to a folder
    /// of <c>.prg</c>/<c>.grp</c> files copied from C:\EDIABAS\ECU. Every file must parse, every
    /// job must be described, and every table must read.
    /// </summary>
    [Fact]
    public void RealFiles_WhenGiven()
    {
        var dir = Environment.GetEnvironmentVariable("SGBD_DIR");
        if (string.IsNullOrEmpty(dir))
        {
            return;
        }

        var files = Directory.EnumerateFiles(dir).Where(p => p.EndsWith(".prg", StringComparison.OrdinalIgnoreCase) || p.EndsWith(".grp", StringComparison.OrdinalIgnoreCase)).ToList();
        Assert.NotEmpty(files);
        foreach (var p in files)
        {
            var f = SgbdFile.Parse(File.ReadAllBytes(p));
            Assert.NotEmpty(f.Jobs);
            Assert.NotNull(f.InfoValue("ECU"));
            foreach (var j in f.Jobs)
            {
                Assert.NotEmpty(f.JobCode(j.Name));
            }

            foreach (var t in f.TableNames)
            {
                Assert.NotNull(f.Table(t));
            }
        }
    }
}

public sealed class EcuFolderReadSgbdTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("ecu-").FullName;

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    [Fact]
    public void APrgWinsOverAGrp_AndANameIsMatchedWhole()
    {
        File.WriteAllBytes(Path.Combine(_dir, "N62_TUE.grp"), [1]);
        File.WriteAllBytes(Path.Combine(_dir, "N62_TUE.PRG"), [2, 3]);
        File.WriteAllBytes(Path.Combine(_dir, "N62_TUE2.prg"), [4]);
        var folder = new EcuFolder(_dir);

        var r = folder.ReadSgbd("n62_tue")!;
        Assert.Equal(("N62_TUE", "prg"), (r.Name, r.Type));
        Assert.Equal([2, 3], r.Data);

        File.Delete(Path.Combine(_dir, "N62_TUE.PRG"));
        Assert.Equal("grp", folder.ReadSgbd("N62_TUE")!.Type);
        Assert.Null(folder.ReadSgbd("N62"));
        Assert.Null(folder.ReadSgbd("..\\N62_TUE"));
    }
}
