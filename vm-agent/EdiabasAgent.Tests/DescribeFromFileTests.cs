using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>An Ecu folder whose files have bytes, for describing from the file.</summary>
public sealed class FakeSgbdFolder : IEcuCatalog
{
    public Dictionary<string, SgbdBytes> Files { get; } = new(StringComparer.OrdinalIgnoreCase);

    public Exception? Throws { get; set; }

    public int Reads { get; private set; }

    public bool Exists(string ecu) => Files.ContainsKey(ecu);

    public EcusResponse? List(string? filter, int max) => new("X", Files.Count, false, [.. Files.Values.Select(f => new EcuFile(f.Name, f.Type))]);

    public SgbdBytes? ReadSgbd(string ecu)
    {
        Reads++;
        if (Throws is { } ex)
        {
            throw ex;
        }

        return Files.GetValueOrDefault(ecu);
    }
}

public class DescribeFromFileTests
{
    private readonly FakeEdiabasApi _api = new();
    private readonly FakeConflicts _conflicts = new();
    private readonly FakeSgbdFolder _folder = new();
    private readonly TelegramLatch _latch = new();
    private readonly RequestAudit _audit = new();

    public DescribeFromFileTests()
    {
        _folder.Files["N62_TUE"] = new SgbdBytes("N62_TUE", "prg", new SgbdBuilder()
            .Info("ECU:ME9.2.2 TUE fuer NG-Motoren \nREVISION:5.003\n")
            .Job("INITIALISIERUNG", "JOBCOMMENT:Initialisierung und Kommunikationsparameter\n")
            .Job("FS_LESEN_DETAIL", "JOBCOMMENT:Fehlerspeicher lesen (ein Fehler / alle Details)\nARG:F_CODE\nARGTYPE:int\nARGCOMMENT:gewaehlter Fehlercode\nRESULT:F_UW_ANZ\nRESULTTYPE:int\nRESULTCOMMENT:Anzahl der Umweltbedingungen\n")
            .Job("STATUS_IBS_MESSWERTE", "JOBCOMMENT:Auslesen von Temperatur, Spannung und Strom der Batterie\n")
            .Job("STATUS_KLAPPE", "JOBCOMMENT:Klappe oeffnen und Status melden\n")
            .Job("STATUS_PAIRING", "JOBCOMMENT:Gibt den Pairing-Status aus\n")
            .Job("STATUS_LEER", code: [0xAA, 0xBB])
            .Job("STEUERN_BATTERIETAUSCH_REGISTRIEREN", "JOBCOMMENT:KWP 2000 $31 30 00 10 00 Bit setzen Batterietausch registrieren\n")
            .Table("FORTTEXTE", ["ORT", "ORTTEXT"], ["0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung"], ["0x2DEE", "anderer Fehler"], ["0xFFFF", "unbekannt"])
            .Build());
        _folder.Files["D_MOTOR"] = new SgbdBytes("D_MOTOR", "grp", new SgbdBuilder().Job("IDENTIFIKATION").Build());
        var bad = new SgbdBuilder().Job("A").Job("B").Build();
        var jobTable = BitConverter.ToInt32(bad, 0x88);
        for (var i = 0; i < 4; i++)
        {
            bad[jobTable + 4 + 0x44 + 0x40 + i] = SgbdFile.Xor; // offset 0
        }

        _folder.Files["BADOFFSET"] = new SgbdBytes("BADOFFSET", "prg", bad);
        _folder.Files["BROKEN"] = new SgbdBytes("BROKEN", "prg", new byte[300]);
    }

    private EdiabasService Service(IEnumerable<string>? reviewed = null, JobPolicy? policy = null)
    {
        var p = policy ?? JobPolicy.Embedded;
        var log = new FakeLog();
        var clock = new FakeClock();
        return new(
            _api,
            _conflicts,
            _folder,
            p,
            new CommentScreen(p.ScreenTerms, p.ScreenIgnore, reviewed ?? []),
            clock,
            new CableUse(),
            log,
            new DllLoadState(),
            30,
            60,
            20,
            telegrams: new TelegramCheck(TelegramCheckModes.Enforce, @"C:\EDIABAS\BIN\EDIABAS.INI", new FakeTraceFiles(), TelegramRule.Embedded, _latch, log, clock));
    }

    [Fact]
    public void List_ReadsEveryJobAndItsVerdict_WithoutEdiabas()
    {
        var r = Service().DescribeListFromFile("n62_tue", null, _audit).Value!;

        Assert.Equal("N62_TUE", r.Ecu);
        Assert.Equal("N62_TUE", r.Variant);
        Assert.Equal("N62_TUE.prg", r.File);
        Assert.Equal("file", r.Source);
        Assert.Equal("ME9.2.2 TUE fuer NG-Motoren", r.Info["ECU"]);
        Assert.Equal(["FORTTEXTE"], r.Tables);
        Assert.Equal(7, r.JobCount);
        Assert.Null(r.CommentsCutOff);

        var v = r.Jobs.ToDictionary(j => j.Name, j => j.Verdict);
        Assert.Equal(new JobVerdict(false, "default_deny", Review.NotRequired), v["INITIALISIERUNG"]);
        Assert.Equal(new JobVerdict(true, "allow.global", Review.NotRequired), v["FS_LESEN_DETAIL"]);
        Assert.Equal(new JobVerdict(true, "allow.pattern", Review.Passed), v["STATUS_IBS_MESSWERTE"]);
        Assert.Equal(new JobVerdict(true, "allow.pattern", Review.NeedsReview), v["STATUS_KLAPPE"]);
        Assert.Equal(new JobVerdict(true, "allow.pattern", Review.NeedsReview), v["STATUS_LEER"]);
        Assert.Equal(new JobVerdict(false, "deny.substring:STEUER", Review.NotRequired), v["STEUERN_BATTERIETAUSCH_REGISTRIEREN"]);
        Assert.Null(r.Jobs.Single(j => j.Name == "STATUS_LEER").Comment);

        // EDIABAS is never touched, and a BMW tool holding the cable does not matter.
        Assert.Empty(_api.Calls);
        Assert.Equal(0, _conflicts.Calls);
        Assert.Equal("N62_TUE", _audit.Ecu);
    }

    [Fact]
    public void List_WithABmwToolRunning_StillAnswers()
    {
        _conflicts.Answers[0] = [new ConflictingProcess("NCSEXPER", 1)];
        Assert.True(Service().DescribeListFromFile("N62_TUE", null, _audit).Ok);
        Assert.Empty(_api.Calls);
    }

    [Fact]
    public void List_Filter()
    {
        var r = Service().DescribeListFromFile("N62_TUE", "batt", _audit).Value!;
        Assert.Equal(["STEUERN_BATTERIETAUSCH_REGISTRIEREN"], r.Jobs.Select(j => j.Name));
    }

    [Fact]
    public void APinnedApproval_MatchesTheFileDescription()
    {
        var hash = CommentScreen.DescriptionHash("Gibt den Pairing-Status aus");
        var r = Service(reviewed: [$"N62_TUE:STATUS_PAIRING@{hash}"]).DescribeListFromFile("N62_TUE", "PAIRING", _audit).Value!;
        Assert.Equal(Review.Reviewed, r.Jobs.Single().Verdict.Review);
    }

    [Fact]
    public void Job_ArgumentsResultsAndHash()
    {
        var r = Service().DescribeJobFromFile("N62_TUE", "fs_lesen_detail", _audit).Value!;

        Assert.Equal("FS_LESEN_DETAIL", r.Job);
        Assert.Equal("file", r.Source);
        Assert.Equal("Fehlerspeicher lesen (ein Fehler / alle Details)", r.Comment);
        Assert.Equal(CommentScreen.DescriptionHash(r.Comment!), r.DescriptionHash);
        Assert.Equal(new JobParameterInfo("F_CODE", "int", "gewaehlter Fehlercode"), Assert.Single(r.Arguments));
        Assert.Equal(new JobParameterInfo("F_UW_ANZ", "int", "Anzahl der Umweltbedingungen"), Assert.Single(r.Results));
        Assert.Empty(_api.Calls);
    }

    [Fact]
    public void Code_IsBase64OfTheJobsCode_OnlyWhenAsked()
    {
        var expected = Convert.ToBase64String([0xAA, 0xBB]);

        var plain = Service().DescribeListFromFile("N62_TUE", "LEER", _audit).Value!;
        Assert.Null(Assert.Single(plain.Jobs).Code);
        var withCode = Service().DescribeListFromFile("N62_TUE", "LEER", _audit, code: true).Value!;
        Assert.Equal(expected, Assert.Single(withCode.Jobs).Code);
        Assert.All(Service().DescribeListFromFile("N62_TUE", "STATUS_K", _audit, code: true).Value!.Jobs, j => Assert.NotNull(j.Code));

        Assert.Null(Service().DescribeJobFromFile("N62_TUE", "STATUS_LEER", _audit).Value!.Code);
        Assert.Equal(expected, Service().DescribeJobFromFile("N62_TUE", "status_leer", _audit, code: true).Value!.Code);
    }

    [Fact]
    public void Detail_AddsArgumentsAndResultsToEveryListedJob()
    {
        var r = Service().DescribeListFromFile("N62_TUE", null, _audit, detail: true).Value!;

        Assert.All(r.Jobs, j => { Assert.NotNull(j.Arguments); Assert.NotNull(j.Results); });
        var one = r.Jobs.Single(j => j.Name == "FS_LESEN_DETAIL");
        Assert.Equal(new JobParameterInfo("F_CODE", "int", "gewaehlter Fehlercode"), Assert.Single(one.Arguments!));
        Assert.Equal(new JobParameterInfo("F_UW_ANZ", "int", "Anzahl der Umweltbedingungen"), Assert.Single(one.Results!));
        Assert.Empty(r.Jobs.Single(j => j.Name == "STATUS_LEER").Arguments!);
        var single = Service().DescribeJobFromFile("N62_TUE", "FS_LESEN_DETAIL", _audit).Value!;
        Assert.Equal(single.Arguments, one.Arguments);
        Assert.Equal(single.Results, one.Results);
    }

    [Fact]
    public void WithoutDetail_ArgumentsAndResultsAreAbsentFromTheJson()
    {
        var r = Service().DescribeListFromFile("N62_TUE", "LEER", _audit).Value!;
        var plain = ApiJson.Serialize(r.Jobs.Single());
        Assert.DoesNotContain("arguments", plain);
        Assert.DoesNotContain("results", plain);

        var detailed = ApiJson.Serialize(Service().DescribeListFromFile("N62_TUE", "LEER", _audit, detail: true).Value!.Jobs.Single());
        Assert.Contains("\"arguments\":[]", detailed);
        Assert.Contains("\"results\":[]", detailed);
    }

    [Fact]
    public void ACorruptJobOffset_IsSgbdUnreadable_WithOrWithoutCode()
    {
        Assert.Equal(ApiErrors.SgbdUnreadable, Service().DescribeListFromFile("BADOFFSET", null, _audit, code: true).Failure!.Error.Code);
        Assert.Equal(ApiErrors.SgbdUnreadable, Service().DescribeJobFromFile("BADOFFSET", "A", _audit, code: true).Failure!.Error.Code);
    }

    [Fact]
    public void Job_ADeniedJobCanBeDescribed()
    {
        var r = Service().DescribeJobFromFile("N62_TUE", "STEUERN_BATTERIETAUSCH_REGISTRIEREN", _audit).Value!;
        Assert.False(r.Verdict.Allowed);
        Assert.Equal("deny.substring:STEUER", r.Verdict.Rule);
    }

    [Fact]
    public void Job_Unknown()
    {
        var f = Service().DescribeJobFromFile("N62_TUE", "NOPE", _audit).Failure!;
        Assert.Equal(ApiErrors.JobNotFound, f.Error.Code);
        Assert.Equal(404, f.Status);
    }

    [Fact]
    public void Job_BadShape_IsRefusedBeforeTheFileIsRead()
    {
        var f = Service().DescribeJobFromFile("N62_TUE", "A;B", _audit).Failure!;
        Assert.Equal(ApiErrors.JobNotAllowed, f.Error.Code);
        Assert.Equal(0, _folder.Reads);
    }

    [Fact]
    public void Table_RowsMatchingTheFilter()
    {
        var r = Service().ReadTableFromFile("N62_TUE", "forttexte", "2ded", _audit).Value!;

        Assert.Equal("FORTTEXTE", r.Table);
        Assert.Equal(["ORT", "ORTTEXT"], r.Columns);
        Assert.Equal(3, r.RowCount);
        Assert.Equal(1, r.Matched);
        Assert.Equal(["0x2DED", "CDKPMRUHV - Powermanagement, Ruhestromüberwachung"], Assert.Single(r.Rows));
        Assert.False(r.Truncated);
        Assert.Equal(3, Service().ReadTableFromFile("N62_TUE", "FORTTEXTE", null, _audit).Value!.Rows.Count);
    }

    [Fact]
    public void Table_Unknown()
    {
        Assert.Equal(ApiErrors.TableNotFound, Service().ReadTableFromFile("N62_TUE", "NOPE", null, _audit).Failure!.Error.Code);
    }

    [Fact]
    public void Latched_RefusesBeforeTheFileIsRead()
    {
        _latch.Set(new TelegramLatchInfo("2026-11-29T13:43:05Z", ApiErrors.TelegramNotAllowed, "no_concept", "XGate fkt 29", null, "B8 12 F1 02 1A 80", "refused"));
        var svc = Service();

        Assert.Equal(ApiErrors.TelegramNotAllowed, svc.DescribeListFromFile("N62_TUE", null, _audit).Failure!.Error.Code);
        Assert.Equal(ApiErrors.TelegramNotAllowed, svc.DescribeJobFromFile("N62_TUE", "IDENT", _audit).Failure!.Error.Code);
        Assert.Equal(ApiErrors.TelegramNotAllowed, svc.ReadTableFromFile("N62_TUE", "FORTTEXTE", null, _audit).Failure!.Error.Code);
        Assert.Equal(0, _folder.Reads);
    }

    [Fact]
    public void BrokenPolicy_RefusesEverything()
    {
        var broken = JobPolicy.Parse("{}");
        var f = Service(policy: broken).DescribeListFromFile("N62_TUE", null, _audit).Failure!;
        Assert.Equal(ApiErrors.JobNotAllowed, f.Error.Code);
        Assert.Equal(0, _folder.Reads);
    }

    [Fact]
    public void AGroupFile_IsNotDescribed()
    {
        var f = Service().DescribeListFromFile("D_MOTOR", null, _audit).Failure!;
        Assert.Equal(ApiErrors.SgbdUnreadable, f.Error.Code);
        Assert.Equal(422, f.Status);
        Assert.Equal("group_file", Assert.IsType<SgbdUnreadableDetails>(f.Error.Details).Reason);
    }

    [Fact]
    public void NoSuchFile()
    {
        var f = Service().DescribeListFromFile("NOPE", null, _audit).Failure!;
        Assert.Equal(ApiErrors.EcuNotFound, f.Error.Code);
    }

    [Fact]
    public void NotAnSgbd_AndUnreadable()
    {
        Assert.Equal(ApiErrors.SgbdUnreadable, Service().DescribeListFromFile("BROKEN", null, _audit).Failure!.Error.Code);

        _folder.Throws = new IOException("locked");
        var f = Service().DescribeListFromFile("N62_TUE", null, _audit).Failure!;
        Assert.Equal(ApiErrors.SgbdUnreadable, f.Error.Code);
        Assert.Equal("the file could not be read", ((SgbdUnreadableDetails)f.Error.Details!).Reason);
    }
}
