using System.Text;
using System.Text.Json;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

public class GateLogTests
{
    [Theory]
    [InlineData(null, GateLog.DefaultPath)]
    [InlineData("", GateLog.DefaultPath)]
    [InlineData("Mode=log\r\n", GateLog.DefaultPath)]
    [InlineData("Mode=log\r\nLogPath=D:\\x\\g.log\r\n", "D:\\x\\g.log")]
    [InlineData("\uFEFF[XGate]\r\n logpath = D:\\a.log \r\n", "D:\\a.log")]
    [InlineData("LogPath=D:\\a.log\nLogPath=D:\\b.log", "D:\\b.log")]
    [InlineData("LogPath=D:\\a.log\nLogPath=", GateLog.DefaultPath)]
    [InlineData("; LogPath=D:\\a.log\n# LogPath=D:\\b.log", GateLog.DefaultPath)]
    public void LogPath_AsTheGateReadsIt(string? ini, string expected) =>
        Assert.Equal(expected, GateLog.LogPathFrom(Utf8(ini)));

    /// <summary>A text's UTF-8 bytes, the bytes the gate's tests feed it; null: no file.</summary>
    private static byte[]? Utf8(string? text) => text is null ? null : Encoding.UTF8.GetBytes(text);

    /// <summary>Without a <c>GATE:</c> interface there is no gate log to check, whatever
    /// <c>XGate.ini</c> says: a path here would make every job a <c>gate_not_seen</c> finding.</summary>
    [Fact]
    public void LogPathFor_WithoutTheGate_IsNull()
    {
        Assert.Null(GateLog.LogPathFor(false, null));
        Assert.Null(GateLog.LogPathFor(false, Utf8("LogPath=D:\\x\\g.log\r\n")));
        Assert.Equal(GateLog.DefaultPath, GateLog.LogPathFor(true, null));
        Assert.Equal("D:\\x\\g.log", GateLog.LogPathFor(true, Utf8("LogPath=D:\\x\\g.log\r\n")));
    }

    public static TheoryData<int, string> IniCases()
    {
        var data = new TheoryData<int, string>();
        var i = 0;
        foreach (var c in IniCaseList().EnumerateArray())
        {
            data.Add(i++, c.GetProperty("name").GetString()!);
        }

        return data;
    }

    private static JsonElement IniCaseList()
    {
        using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(JobPolicyTests.PolicyDir(), "xgate-ini-cases.json")));
        return doc.RootElement.GetProperty("cases").Clone();
    }

    /// <summary>A case's file: its <c>hex</c> bytes, else its <c>text</c> as UTF-8 (the bytes
    /// gate/src/ini_cases_test.zig feeds the gate's parser); null text: no file.</summary>
    private static byte[]? IniBytes(JsonElement c) =>
        c.TryGetProperty("hex", out var hex)
            ? Convert.FromHexString(hex.GetString()!.Replace(" ", "", StringComparison.Ordinal))
            : Utf8(c.GetProperty("text").GetString());

    /// <summary>policy/xgate-ini-cases.json: gate/src/ini_cases_test.zig runs the same bytes
    /// through the gate's parser.</summary>
    [Theory]
    [MemberData(nameof(IniCases))]
    public void Mode_AsTheGateReadsIt(int index, string name)
    {
        var c = IniCaseList()[index];
        Assert.True(c.GetProperty("mode").GetString() == GateLog.ModeFrom(IniBytes(c)), name);
    }

    [Theory]
    [MemberData(nameof(IniCases))]
    public void LogPath_FromTheSharedCases(int index, string name)
    {
        var c = IniCaseList()[index];
        Assert.True((c.GetProperty("logPath").GetString() ?? GateLog.DefaultPath) == GateLog.LogPathFrom(IniBytes(c)), name);
    }

    [Fact]
    public void IniBesideDll() =>
        Assert.Equal(@"C:\EDIABAS\BIN\XGate.ini", GateLog.IniBesideDll(@"C:\EDIABAS\BIN\api32.dll"));

    // Lines from the VM's XGate.log, desk run 2026-11-25 (gate in enforce mode).
    private const string Desk =
        "2026-11-25 11:48:52.447 CALL fkt=14 ifhGetPowerState wParam=0 ch=1 len=0 data=- concept=010F verdict=allow fwd=yes rc=0 outLen=8 out=FFFFFFFFFFFFFFFF\r\n" +
        "2026-11-25 11:48:52.905 REFUSED service fkt=29 frame=8457F130910100\r\n" +
        "2026-11-25 11:48:52.905 LATCHED\r\n" +
        "2026-11-25 11:48:52.905 CALL fkt=29 ifhSendTelegram wParam=0 ch=1 len=7 data=8457F130910100 concept=010F verdict=refuse:service fwd=no rc=-1\r\n";

    [Fact]
    public void Parse_TheDeskRefusal()
    {
        var s = GateLog.Parse(Desk);
        Assert.Equal(2, s.Calls);
        var r = Assert.Single(s.Refusals);
        Assert.Equal(new GateLog.Refusal(false, "service", 29, "84 57 F1 30 91 01 00"), r);
    }

    [Fact]
    public void Parse_LogModeAndOddFrames()
    {
        var s = GateLog.Parse(
            "2026-11-25 10:00:00.000 WOULD_REFUSE function fkt=41 frame=00\n" +
            "2026-11-25 10:00:00.001 REFUSED function fkt=54 frame=-\n" +
            "2026-11-25 10:00:00.002 REFUSED malformed fkt=29 frame=(null)\n" +
            "2026-11-25 10:00:00.003 REFUSED service fkt=29 frame=8457+300\n" +
            "REFUSED service fkt=29 frame=00\n");
        Assert.Equal(
            [
                new GateLog.Refusal(true, "function", 41, "00"),
                new GateLog.Refusal(false, "function", 54, null),
                new GateLog.Refusal(false, "malformed", 29, "(null)"),
                new GateLog.Refusal(false, "service", 29, "8457+300"),
            ],
            s.Refusals);
        Assert.Equal(0, s.Calls);
    }

    [Fact]
    public void Parse_CheckLines()
    {
        var s = GateLog.Parse(
            "2026-11-29 10:00:00.000 CHECK compat=6 fwd=yes rc=0 mode=enforce rule=v2 list=703efcbd63c0\r\n" +
            "2026-11-29 10:00:00.001 CALL fkt=14 ifhGetPowerState verdict=allow fwd=yes rc=0\r\n" +
            "2026-11-29 10:00:01.000 CHECK compat=6 fwd=yes rc=0\r\n");
        Assert.Equal([new GateLog.Check("enforce", 2, "703efcbd63c0"), new GateLog.Check(null, null, null)], s.Checks);
        Assert.Equal(1, s.Calls);
    }

    [Fact]
    public void Parse_CheckLine_WithTextAfterTheList()
    {
        var s = GateLog.Parse("2026-11-29 10:00:00.000 CHECK compat=6 fwd=yes rc=1 mode=log rule=v2 list=5582f713aa89 (XStd32.dll not loaded) layout=unsupported (every call will be refused)\n");
        Assert.Equal(new GateLog.Check("log", 2, "5582f713aa89"), Assert.Single(s.Checks));
    }
}
