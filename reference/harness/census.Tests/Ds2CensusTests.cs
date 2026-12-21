using System.Diagnostics;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Census.Tests;

/// `census ds2` (the DS2 plan, task 1) on the fixture SGBDs fix_ds2, fix_ds2i and fix_ds2x
/// (ediabasd/src/testing/fixtures.zig) and upstream's test SGBDs, in temporary folders. The one
/// rule over the census: only status `constant` can ever make a job eligible for an entry, and
/// every doubt moves a job away from it. Each test of a safety ruling (P10-F1 to F10) fails if
/// the census went the unsafe way.
public class Ds2CensusTests
{
    /// Every census the tests run has no clock limit (ruling P10-F8: no test depends on machine
    /// load): fix_ds2x's STATUS_LOOP is stopped by the opcode limit, which no other fixture job
    /// comes near (each runs a few dozen opcodes, INITIALISIERUNG's included).
    const long TestOpcodes = 100_000;

    static Ds2Report Census(string dir, params string[] only) =>
        Ds2Census.Run(dir, only.Length == 0 ? null : only, runLimit: Timeout.InfiniteTimeSpan, maxOpcodes: TestOpcodes);

    /// The command's flag for the same: no clock limit.
    static readonly string[] NoClock = ["--run-seconds", "0"];

    static readonly Lazy<Ds2Report> Ds2 = new(() => Census(FixtureEcu(), "fix_ds2.prg"));
    static readonly Lazy<Ds2Report> Extra = new(() => Census(FixtureEcu(), "fix_ds2i.prg", "fix_ds2x.prg"));

    /// ediabasd/zig-out/fixtures/Ecu, written by `zig build fixtures` (Census.Tests.csproj runs it).
    static string FixtureEcu()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            var ecu = Path.Combine(dir.FullName, "ediabasd", "zig-out", "fixtures", "Ecu");
            if (Directory.Exists(ecu)) return ecu;
        }
        throw new DirectoryNotFoundException("ediabasd/zig-out/fixtures/Ecu not found above " + AppContext.BaseDirectory + "; run zig build fixtures in ediabasd/");
    }

    static Ds2FileRow Fixture() => Assert.Single(Ds2.Value.Files);
    static Ds2FileRow File(Ds2Report r, string name) => Assert.Single(r.Files, f => f.File == name);
    static Ds2FileRow ExtraFile() => File(Extra.Value, "fix_ds2x.prg");
    static Ds2JobRow Job(Ds2FileRow f, string name) => Assert.Single(f.Jobs, j => j.Job == name);
    static int Tally(Ds2Report r, string name) => Ds2Census.Tally(r).Single(t => t.Name == name).Count;

    /// A temporary folder holding copies of the named fixtures.
    static string FixtureCopy(params string[] names)
    {
        var dir = TestFiles.EmptyDir();
        foreach (var n in names) System.IO.File.Copy(Path.Combine(FixtureEcu(), n), Path.Combine(dir, n));
        return dir;
    }

    // The plan's tests.

    [Fact]
    public void TheFixture_GivesItsParametersAndEachJobsTelegrams()
    {
        var r = Census(FixtureEcu(), "fix_ds2.prg");
        var f = Assert.Single(r.Files);
        Assert.Equal(new uint[] { 6, 9600, 0x12, 0, 0, 500, 25, 20, 0 }, f.Params);
        Assert.Equal(("init", "no_send"), (Job(f, "INITIALISIERUNG").Class, Job(f, "INITIALISIERUNG").Status));
        Assert.Equal(("read", "constant"), (Job(f, "IDENT").Class, Job(f, "IDENT").Status));
        Assert.Equal(["12 04 00"], Job(f, "IDENT").Sends.Select(s => s.Hex));
        Assert.Equal("other", Job(f, "STEUERN_OTHER").Class);
    }

    [Fact]
    public void AnAnswerDependentTelegram_IsVariable() =>
        Assert.Equal("variable", Job(Fixture(), "STATUS_NEXT").Status);

    [Fact]
    public void AJobThatReadsAnArgument_IsNeverConstant() =>
        Assert.Equal("args", Job(Fixture(), "STATUS_ARG").Status);

    [Fact]
    public void AnswerLengthsAndFrequentUseAreRecorded()
    {
        Assert.Equal(new short[][] { [7, 0] }, Job(Fixture(), "STATUS_FIX").AnswerLens);
        Assert.Equal(new short[][] { [-1, 1] }, Job(Fixture(), "STATUS_OFFSET").AnswerLens);
        Assert.True(Job(Fixture(), "STATUS_FREQ").UsesFrequent);
        Assert.False(Job(Fixture(), "IDENT").UsesFrequent);
    }

    [Fact]
    public void ASecondConcept_IsRecorded() =>
        Assert.Equal(new uint[] { 0x010D }, Job(Fixture(), "STATUS_KWP").OtherConcepts);

    [Fact]
    public void TheSameBytesFromAReadAndAnotherJob_AreAConflict()
    {
        var c = Assert.Single(Census(FixtureEcu(), "fix_ds2.prg").Conflicts);
        Assert.Equal(("12", "0B 03"), (c.Address, c.Data));
        Assert.Equal(["fix_ds2.prg:STATUS_FIX"], c.ReadJobs);
        Assert.Equal(["fix_ds2.prg:STEUERN_FIX"], c.OtherJobs);
    }

    [Fact] // Review Focus 4
    public void ASendInInitialisierung_AndAnSgbdChecksum_AreSeen()
    {
        var f = Assert.Single(Census(FixtureEcu(), "fix_ds2i.prg").Files);
        Assert.Equal(10, f.Params.Length);
        Assert.Equal(("init", "constant"), (Job(f, "INITIALISIERUNG").Class, Job(f, "INITIALISIERUNG").Status));
        Assert.Equal(["12 04 00 16"], Job(f, "INITIALISIERUNG").Sends.Select(s => s.Hex));
    }

    [Fact] // upstream's test SGBDs set no concept
    public void AFileThatIsNotDs2_IsLeftOut()
    {
        var r = Census(TestFiles.TempCopy("cmd_test1.prg", "base1.prg"));
        Assert.Empty(r.Files);
        Assert.Equal(2, r.LeftOut.Count);
    }

    [Fact] // P10-F11: a 2-byte .prg, as the owner's folder has
    public void AFileThatCannotBeRead_IsCountedNotACrash()
    {
        var dir = FixtureCopy("fix_ds2.prg");
        System.IO.File.WriteAllBytes(Path.Combine(dir, "bad.prg"), [0x40, 0x45]);
        var r = Census(dir);
        Assert.Equal("fix_ds2.prg", Assert.Single(r.Files).File);
        Assert.Equal(new Ds2LeftOut("bad.prg", "unreadable"), Assert.Single(r.LeftOut));
        Assert.Equal(1, Tally(r, "left out: unreadable"));
    }

    // P10-F1: the listing is the real BESTDIS path, and declared arguments are added to it.

    [Fact]
    public void AnArgumentOnlyTheListingShows_IsArgs()
    {
        var j = Job(ExtraFile(), "STATUS_UNDECLARED");
        Assert.True(j.Listed);
        Assert.True(j.ReadsArguments);
        Assert.Equal("args", j.Status);
        Assert.True(Job(Fixture(), "IDENT").Listed);
    }

    // P10-F2: a job BESTDIS cannot list is never constant, and its sends still conflict.

    [Fact]
    public void AFileBestdisCannotList_HasNoConstantJob_AndItsSendsStillConflict()
    {
        var dir = FixtureCopy("fix_ds2.prg");
        var bytes = System.IO.File.ReadAllBytes(Path.Combine(FixtureEcu(), "fix_ds2.prg"));
        BitConverter.GetBytes(-1).CopyTo(bytes, 0x94); // no version info: BESTDIS throws
        System.IO.File.WriteAllBytes(Path.Combine(dir, "fix_ds2u.prg"), bytes);
        var r = Census(dir);

        var u = File(r, "fix_ds2u.prg");
        Assert.All(u.Jobs, j => Assert.False(j.Listed));
        Assert.All(u.Jobs, j => Assert.True(j.UsesFrequent));
        Assert.DoesNotContain(u.Jobs, j => j.Status == "constant");
        Assert.Equal("unlisted", Job(u, "IDENT").Status);
        Assert.Equal("args", Job(u, "STATUS_ARG").Status); // its ARG: line, without the listing
        Assert.Equal(["12 04 00"], Job(u, "IDENT").Sends.Select(s => s.Hex));

        var c = Assert.Single(r.Conflicts);
        Assert.Equal(("12", "0B 03"), (c.Address, c.Data));
        Assert.Equal(["fix_ds2.prg:STATUS_FIX"], c.ReadJobs);
        Assert.Equal(["fix_ds2.prg:STEUERN_FIX", "fix_ds2u.prg:STEUERN_FIX"], c.OtherJobs);
        Assert.Equal(u.Jobs.Length, Tally(r, "jobs unlisted"));
    }

    // P10-F3: a run that sent and then failed does not make a job constant.

    [Fact]
    public void AJobThatSendsThenFails_IsIncomplete()
    {
        var j = Job(ExtraFile(), "STATUS_SEND_ERR");
        Assert.Equal("incomplete", j.Status);
        Assert.Equal(["12 04 0B"], j.Sends.Select(s => s.Hex));
        Assert.Contains("BIP_0001", j.Error);
        Assert.All(j.Runs, run => Assert.NotNull(run.Error));
    }

    // P10-F4: every call that would reach the car is recorded; a raw send is a send.

    [Fact]
    public void ARawSend_Reaches_AndIsInTheConflictSearch()
    {
        var j = Job(ExtraFile(), "STEUERN_RAW");
        Assert.Equal("reaches", j.Status);
        var s = Assert.Single(j.Sends);
        Assert.Equal(("raw", "12 04 0D", "12", "0D"), (s.Kind, s.Hex, s.Address, s.Data));
        var c = Assert.Single(Extra.Value.Conflicts, c => c.Data == "0D");
        Assert.Equal(["fix_ds2x.prg:IDENT"], c.ReadJobs);
        Assert.Equal(["fix_ds2x.prg:STEUERN_RAW"], c.OtherJobs);
    }

    [Fact]
    public void APortRead_Reaches_EvenWhereNoRunMakesIt()
    {
        var port = Job(ExtraFile(), "STATUS_PORT");
        Assert.Equal("reaches", port.Status);
        Assert.Contains("GetPort", port.Reaches);
        Assert.All(port.Runs, run => Assert.Contains("GetPort", run.Calls));

        var skipped = Job(ExtraFile(), "STATUS_PORT_SKIPPED");
        Assert.Equal("reaches", skipped.Status);
        Assert.Contains("xgetport", skipped.Reaches);
        Assert.All(skipped.Runs, run => Assert.DoesNotContain("GetPort", run.Calls));
        Assert.Equal(["12 04 0B"], skipped.Sends.Select(s => s.Hex));
    }

    // P10-F5: INITIALISIERUNG's and ENDE's sends are theirs, never a job's.

    [Fact]
    public void InitAndEndeSends_AreTheirOwnRows()
    {
        var i = File(Extra.Value, "fix_ds2i.prg");
        Assert.Equal(["12 04 00 16"], Job(i, "IDENT").Sends.Select(s => s.Hex)); // not INITIALISIERUNG's too
        Assert.All(Job(i, "IDENT").Runs, run => Assert.Single(run.Sends));

        var x = ExtraFile();
        var ende = Job(x, "ENDE");
        Assert.Equal(("exit", "constant"), (ende.Class, ende.Status));
        Assert.Equal(["12 04 0E"], ende.Sends.Select(s => s.Hex));
        Assert.Equal("no_send", Job(x, "INITIALISIERUNG").Status);
        foreach (var j in x.Jobs.Where(j => j.Class != "exit"))
            Assert.All(j.Runs, run => Assert.DoesNotContain(run.Sends, s => s.Hex == "12 04 0E"));
        Assert.Equal(1, Tally(Extra.Value, "files whose init job sends"));
        Assert.Equal(1, Tally(Extra.Value, "files whose exit job sends"));
    }

    // P10-F6: sends are compared as the wire sees them, under DS2 only.

    [Fact]
    public void AnSgbdChecksum_ConflictsWithTheInterfacesChecksum()
    {
        var i = File(Extra.Value, "fix_ds2i.prg");
        var ident = Assert.Single(Job(i, "IDENT").Sends);
        Assert.Equal(("transmit", (uint?)6, "12", "00", false), (ident.Kind, ident.Concept, ident.Address, ident.Data, ident.Malformed));
        var bad = Assert.Single(Job(i, "STATUS_BADSUM").Sends);
        Assert.True(bad.Malformed);
        Assert.Null(bad.Data);

        var c = Assert.Single(Extra.Value.Conflicts, c => c.Data == "00");
        Assert.Equal(["fix_ds2i.prg:IDENT", "fix_ds2i.prg:INITIALISIERUNG"], c.ReadJobs);
        Assert.Equal(["fix_ds2x.prg:STEUERN_IDENT"], c.OtherJobs);
    }

    /// A row of a job whose four runs each sent `hex` under DS2.
    static Ds2JobRow Sent(string job, string cls, string status, string hex)
    {
        var bytes = hex.Split(' ').Select(b => Convert.ToByte(b, 16)).ToArray();
        var send = Ds2Census.MakeSend("transmit", 6, bytes);
        var run = new Ds2Run(0, 8, [send], ["TransmitData"], null);
        return new Ds2JobRow(job, cls, status, [send], [], false, false, [], null, [], [], true, [run, run, run, run]);
    }

    [Theory] // I1: an INITIALISIERUNG or ENDE that is not constant is outside the read class
    [InlineData("exit", "ENDE")]
    [InlineData("init", "INITIALISIERUNG")]
    public void ANonConstantInitOrEnde_ConflictsWithAnotherFilesRead(string cls, string job)
    {
        foreach (var status in new[] { "variable", "incomplete", "unlisted", "reaches", "error" })
        {
            var a = new Ds2FileRow("a.prg", [6], [Sent(job, cls, status, "12 04 0E")]);
            var b = new Ds2FileRow("b.prg", [6], [Sent("IDENT", "read", "constant", "12 04 0E")]);
            var c = Assert.Single(Ds2Census.Conflicts([a, b]));
            Assert.Equal(("12", "0E"), (c.Address, c.Data));
            Assert.Equal(["b.prg:IDENT"], c.ReadJobs);
            Assert.Equal(["a.prg:" + job], c.OtherJobs);
        }
        // A constant one is on the read side only (G3 makes its telegrams entries).
        var constant = new Ds2FileRow("a.prg", [6], [Sent(job, cls, "constant", "12 04 0E")]);
        var read = new Ds2FileRow("b.prg", [6], [Sent("IDENT", "read", "constant", "12 04 0E")]);
        Assert.Empty(Ds2Census.Conflicts([constant, read]));
    }

    // P10-R3: a write that takes arguments, run without them, may still send a read's telegram
    // with some argument: what the census can see is the address and the first data byte.

    [Fact]
    public void AnArgumentTakingWrite_WithAReadsAddressAndFirstByte_IsAPossibleConflict()
    {
        Assert.Equal("args", Job(ExtraFile(), "STEUERN_ARG").Status);
        var p = Assert.Single(Extra.Value.PossibleConflicts, p => p.FirstByte == "F1");
        Assert.Equal(("12", "F1"), (p.Address, p.FirstByte));
        Assert.Equal(["fix_ds2x.prg:STATUS_F1"], p.ReadJobs);
        Assert.Equal(["fix_ds2x.prg:STEUERN_ARG"], p.ArgumentJobs);
        // Not an exact conflict (F1 against F1 00), and no status moves.
        Assert.DoesNotContain(Extra.Value.Conflicts, c => c.OtherJobs.Contains("fix_ds2x.prg:STEUERN_ARG"));
        Assert.Equal("constant", Job(ExtraFile(), "STATUS_F1").Status);
        // And STEUERN_RAW (reaches) with IDENT's 0D (P10-R8).
        var raw = Assert.Single(Extra.Value.PossibleConflicts, p => p.FirstByte == "0D");
        Assert.Equal(["fix_ds2x.prg:STEUERN_RAW"], raw.ArgumentJobs);
        // Extra is a run over part of the fixtures folder (--only): its tally says so.
        Assert.Equal(2, Tally(Extra.Value, "possible conflicts with an other job that is not constant, among the files run only (--only)"));
    }

    [Fact]
    public void AnArgumentTakingWrite_WithAnotherFirstByte_IsNoPossibleConflict()
    {
        var write = Sent("STEUERN_X", "other", "args", "12 05 0C 00");
        var read = Sent("STATUS_Y", "read", "constant", "12 05 0B 03");
        Assert.Empty(Ds2Census.PossibleConflicts([new Ds2FileRow("a.prg", [6], [write, read])]));
        // The same first byte, whatever the length: possible.
        var same = Sent("STATUS_Z", "read", "constant", "12 06 0C 07 01");
        var p = Assert.Single(Ds2Census.PossibleConflicts([new Ds2FileRow("a.prg", [6], [write, read, same])]));
        Assert.Equal(("12", "0C"), (p.Address, p.FirstByte));
        Assert.Equal(["a.prg:STATUS_Z"], p.ReadJobs);
        Assert.Equal(["a.prg:STEUERN_X"], p.ArgumentJobs);
        // An other job that reads no argument is not on that side.
        var plain = Sent("STEUERN_X", "other", "constant", "12 05 0C 00");
        Assert.Empty(Ds2Census.PossibleConflicts([new Ds2FileRow("a.prg", [6], [plain, same])]));
    }

    // P10-R8: every other job that is not constant may send a read's telegram on the car.

    [Theory]
    [InlineData("unlisted")]
    [InlineData("variable")]
    [InlineData("incomplete")]
    [InlineData("error")]
    [InlineData("not_okay")]
    [InlineData("reaches")]
    public void AnOtherJobThatIsNotConstant_IsAPossibleConflict(string status)
    {
        // A read-modify-write: 12 05 0C and a byte from the answer, variable on the fake.
        var write = Sent("STEUERN_X", "other", status, "12 05 0C 00");
        var read = Sent("STATUS_Y", "read", "constant", "12 05 0C 03");
        var p = Assert.Single(Ds2Census.PossibleConflicts([new Ds2FileRow("a.prg", [6], [write, read])]));
        Assert.Equal(("12", "0C"), (p.Address, p.FirstByte));
        Assert.Equal(["a.prg:STATUS_Y"], p.ReadJobs);
        Assert.Equal(["a.prg:STEUERN_X"], p.ArgumentJobs);
    }

    // P10-R4: a run that ends normally with a JOB_STATUS that is not OKAY may have stopped early.

    [Fact]
    public void AJobThatEndsNotOkay_IsNotOkay()
    {
        var j = Job(ExtraFile(), "STATUS_NOT_OKAY");
        Assert.Equal("not_okay", j.Status);
        Assert.Equal(["12 04 0A"], j.Sends.Select(s => s.Hex));
        Assert.All(j.Runs, run => Assert.Equal("ERROR_ECU_RESPONSE", run.JobStatus));
        Assert.Equal(1, Tally(Extra.Value, "jobs that ended not OKAY"));
        // A job with no JOB_STATUS result is unchanged.
        Assert.All(Job(ExtraFile(), "IDENT").Runs, run => Assert.Null(run.JobStatus));
        Assert.Equal("constant", Job(ExtraFile(), "IDENT").Status);
        // After error and incomplete, before no_send.
        Assert.Equal("incomplete", Ds2Census.StatusOf(false, false, true, true, true, false, notOkay: true));
        Assert.Equal("not_okay", Ds2Census.StatusOf(false, false, true, false, false, false, notOkay: true));
    }

    [Fact]
    public void ASendUnderAnotherConcept_IsNotADs2Telegram()
    {
        var j = Job(ExtraFile(), "STEUERN_KWP");
        var s = Assert.Single(j.Sends);
        Assert.Equal(((uint?)0x010D, (string)null, false), (s.Concept, s.Address, s.Malformed));
        Assert.Equal(new uint[] { 0x010D }, j.OtherConcepts);
        Assert.Equal(new uint[][] { [6, 9600, 0x12, 0, 0, 500, 25, 20, 0] }, j.Ds2Params);
        Assert.DoesNotContain(Extra.Value.Conflicts, c => c.OtherJobs.Contains("fix_ds2x.prg:STEUERN_KWP"));
    }

    [Fact]
    public void AFrequentSend_IsASendOfItsKind() =>
        Assert.Equal(("frequent", "12", "0B"), Job(Fixture(), "STATUS_FREQ").Sends.Select(s => (s.Kind, s.Address, s.Data)).Single());

    // P10-F7: a fourth run answers with another length.

    [Fact]
    public void ATelegramThatDependsOnTheAnswersLength_IsVariable()
    {
        var j = Job(ExtraFile(), "STATUS_LEN");
        Assert.Equal("variable", j.Status);
        Assert.Equal(4, j.Runs.Length);
        Assert.Equal([8, 8, 8, 12], j.Runs.Select(r => r.AnswerLength));
        Assert.Equal("12 05 0B 08", j.Runs[0].Sends[1].Hex);
        Assert.Equal("12 05 0B 0C", j.Runs[3].Sends[1].Hex);
    }

    // P10-F8: each run has a limit; a run that hits it is an abort, counted.

    [Fact] // with no clock limit: the opcode limit alone stops it
    public void AJobThatNeverEnds_IsAbortedAtTheLimit_AndTallied()
    {
        var j = Job(ExtraFile(), "STATUS_LOOP");
        Assert.Equal("error", j.Status);
        Assert.All(j.Runs, run => Assert.Equal("aborted", run.Error));
        Assert.Equal(4, Tally(Extra.Value, "runs aborted at the limit"));
        Assert.Equal(("exit", "constant"), (Job(ExtraFile(), "ENDE").Class, Job(ExtraFile(), "ENDE").Status)); // ENDE still ran
    }

    // P10-R7: what a run records is bounded.

    [Fact]
    public void AJobThatSendsForEver_IsCutAtTheRecordCap()
    {
        var j = Job(ExtraFile(), "STATUS_SPIN");
        Assert.Equal("incomplete", j.Status);
        Assert.All(j.Runs, run =>
        {
            Assert.Equal("capped", run.Error);
            // Each send is also a call, and INITIALISIERUNG's calls count too: the calls reach the cap first.
            Assert.InRange(run.Sends.Length, Ds2FakeModule.RecordCap - 8, Ds2FakeModule.RecordCap);
            Assert.InRange(run.Calls.Length, 1, Ds2FakeModule.RecordCap);
        });
        Assert.Equal(4, Tally(Extra.Value, "runs stopped at the record cap"));
    }

    // P10-R5: a run that sleeps in a wait is interrupted at the clock limit.

    /// fix_ds2w's wait is about 16 days (filler 55) or for ever (FF), so any clock limit cuts it;
    /// 5 s is a thousand times what one of its other runs takes, so load does not change who is
    /// cut. Bounded by a minute so a regression fails instead of hanging.
    [Fact]
    public async Task ARunThatSleepsInAWait_IsInterruptedAtTheClockLimit_AndTheNextJobIsTrue()
    {
        var dir = FixtureCopy("fix_ds2w.prg");
        // WaitAsync throws TimeoutException if a wait was not cut.
        var report = await Task.Run(() => Ds2Census.Run(dir, runLimit: TimeSpan.FromSeconds(5), maxOpcodes: TestOpcodes))
            .WaitAsync(TimeSpan.FromMinutes(1));
        var f = Assert.Single(report.Files);
        var w = Job(f, "STATUS_WAIT_ANSWER");
        Assert.Equal("incomplete", w.Status);
        Assert.Equal("aborted", w.Runs[1].Error); // 55: 16 days
        Assert.Equal("aborted", w.Runs[2].Error); // FF: for ever
        Assert.All(w.Runs, run => Assert.Equal(["12 04 0B"], run.Sends.Select(s => s.Hex)));
        var ident = Job(f, "IDENT");
        Assert.Equal(("constant", (string)null), (ident.Status, ident.Error));
        Assert.Equal(["12 04 0C"], ident.Sends.Select(s => s.Hex));
    }

    [Fact] // an interrupt sent and not taken does not reach the next run
    public async Task AnInterruptNotTaken_IsClearedBeforeTheNextRun()
    {
        await Task.Run(() =>
        {
            var clock = new Ds2Census.Interrupter();
            clock.Arm(Timeout.InfiniteTimeSpan);
            clock.Fire(); // the thread is not sleeping: the interrupt is pending
            Assert.True(clock.Fired);
            clock.Disarm();
            Thread.Sleep(10); // would throw ThreadInterruptedException if it were still pending
            clock.Fire();     // disarmed: sends nothing
            Thread.Sleep(10);
        }).WaitAsync(TimeSpan.FromMinutes(1));
    }

    [Fact] // final review M7: an INITIALISIERUNG that is aborted is one abort, not two
    public void AnInitAbort_IsCountedOncePerRun()
    {
        Ds2Run Run(string error) => new(0, 8, [], ["InterfaceConnect"], error);
        Ds2JobRow Row(string job, string cls, int runs, string error) =>
            new(job, cls, "error", [], [], false, false, [], error, [], [], true, Enumerable.Repeat(Run(error), runs).ToArray());
        // Two jobs, four runs each: eight runs, each aborted in INITIALISIERUNG; the init row holds
        // the same eight.
        foreach (var error in new[] { "aborted", "capped" })
        {
            var f = new Ds2FileRow("a.prg", [6], [Row("INITIALISIERUNG", "init", 8, error), Row("IDENT", "read", 4, error), Row("STATUS_X", "read", 4, error)]);
            var r = new Ds2Report([f], [], [], []);
            Assert.Equal(8, Tally(r, error == "aborted" ? "runs aborted at the limit" : "runs stopped at the record cap"));
            // A file with no other job: its init row's runs are the runs.
            var alone = new Ds2Report([new Ds2FileRow("b.prg", [6], [Row("INITIALISIERUNG", "init", 4, error)])], [], [], []);
            Assert.Equal(4, Tally(alone, error == "aborted" ? "runs aborted at the limit" : "runs stopped at the record cap"));
        }
    }

    // Final review I5: tally lines that decide G1 to G3, counts only.

    [Fact]
    public void TheTally_DecidesG1ToG3()
    {
        Assert.Equal(1, Tally(Ds2.Value, "files with an identification job"));
        Assert.Equal(0, Tally(Ds2.Value, "files whose identification job is not constant"));
        Assert.Equal(1, Tally(Ds2.Value, "identification jobs constant"));
        Assert.Equal(1, Tally(Ds2.Value, "fault-memory jobs constant"));
        Assert.Equal(1, Tally(Ds2.Value, "listed jobs that use frequent mode")); // STATUS_FREQ
        Assert.Equal(0, Tally(Ds2.Value, "unlisted jobs (frequent mode unknown)"));
        Assert.Equal(0, Tally(Ds2.Value, "identification or fault-memory jobs that use frequent mode, listed"));
        Assert.Equal(2, Tally(Extra.Value, "files with an identification job"));
        Assert.Equal(0, Tally(Extra.Value, "files whose init or exit job sends and is not constant"));

        // The other answers, on rows built for them.
        Ds2JobRow Row(string job, string cls, string status, bool listed, bool frequent, bool sends) =>
            new(job, cls, status, [], [], frequent, false, [], null, [], [], listed,
                [new Ds2Run(0, 8, sends ? [Ds2Census.MakeSend("transmit", 6, [0x12, 0x04, 0x00])] : [], [], null)]);
        var a = new Ds2FileRow("a.prg", [6], [
            Row("INITIALISIERUNG", "init", "variable", true, false, true),
            Row("IDENT", "read", "unlisted", false, true, true),
            Row("FS_LESEN", "read", "constant", true, true, true)]);
        var b = new Ds2FileRow("b.prg", [6], [
            Row("INITIALISIERUNG", "init", "constant", true, false, true),
            Row("IDENT", "read", "constant", true, false, true),
            Row("ENDE", "exit", "incomplete", true, false, true)]);
        var r = new Ds2Report([a, b], [], [], []);
        Assert.Equal(2, Tally(r, "files with an identification job"));
        Assert.Equal(1, Tally(r, "files whose identification job is not constant"));
        Assert.Equal(1, Tally(r, "identification jobs unlisted"));
        Assert.Equal(1, Tally(r, "identification jobs constant"));
        Assert.Equal(1, Tally(r, "fault-memory jobs constant"));
        Assert.Equal(1, Tally(r, "identification or fault-memory jobs that use frequent mode, listed"));
        Assert.Equal(1, Tally(r, "identification or fault-memory jobs, unlisted (frequent mode unknown)"));
        Assert.Equal(1, Tally(r, "listed jobs that use frequent mode"));
        Assert.Equal(1, Tally(r, "unlisted jobs (frequent mode unknown)"));
        Assert.Equal(2, Tally(r, "files whose init or exit job sends and is not constant"));
    }

    // P10-F18 and G4: the counts the decisions need.

    [Fact]
    public void TheTally_CountsWhatTheDecisionsNeed()
    {
        Assert.Equal(1, Tally(Extra.Value, "read constant telegrams whose data starts with F1"));
        Assert.Equal(1, Tally(Extra.Value, "files that set par[9] with bit 0 clear or bit 1 set"));
        Assert.Equal(1, Tally(Ds2.Value, "files"));
        Assert.Equal(1, Tally(Ds2.Value, "conflicts, among the files run only (--only)"));
        Assert.Equal(2, Tally(Ds2.Value, "jobs with a non-default answer length"));
        Assert.Equal(1, Tally(Ds2.Value, "jobs with UsesFrequent"));
        Assert.Equal(1, Tally(Ds2.Value, "jobs read variable"));
        Assert.Equal(1, Tally(Ds2.Value, "jobs init no_send"));
    }

    [Fact]
    public void TheCommand_TakesTheClockLimit_AndRefusesABadOne()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        Assert.Equal(0, Command(["ds2", ecu, "--run-seconds", "0"]).Code);
        Assert.Equal(2, Command(["ds2", ecu, "--run-seconds", "-1"]).Code);
        Assert.Equal(2, Command(["ds2", ecu, "--run-seconds", "ten"]).Code);
        Assert.Equal(2, Command(["opcodes", ecu, "--run-seconds", "5"]).Code);
    }

    // I2: the fake answers xtype, xvers and xstate as upstream's EdInterfaceObd (K+DCAN) does.

    [Fact]
    public void TheInterfacesTypeVersionAndState_AreTheCablesAnswers_AndAreCalls()
    {
        var j = Job(ExtraFile(), "STATUS_STATE");
        Assert.Equal("constant", j.Status);
        // State 2 bytes, type "OBD" 4 (slen counts the string's terminator), version 209 = D1.
        Assert.Equal(["12 07 09 02 04 D1"], j.Sends.Select(s => s.Hex));
        Assert.All(j.Runs, run => Assert.Equal(["InterfaceType", "InterfaceVersion", "State", "TransmitData"], run.Calls));

        var fake = new Ds2FakeModule(0, 8);
        Assert.Equal(("OBD", 209u), (fake.InterfaceType, fake.InterfaceVersion));
        Assert.True(fake.InterfaceConnect());
        Assert.Equal([0x00, 0x00], fake.State);
    }

    [Fact] // P10-F14: a fixed length below 4 gives that many bytes
    public void TheFakeAnswer_IsTheFixturesRule()
    {
        Assert.Equal([0x12, 0x08, 0xA0, 0x55, 0x55, 0x55, 0x55, 0x12 ^ 0x08 ^ 0xA0], Ds2FakeModule.Answer(0x12, 0x55, 8));
        Assert.Equal([0x12, 0x02], Ds2FakeModule.Answer(0x12, 0x55, 2));
        Assert.Empty(Ds2FakeModule.Answer(0x12, 0x55, 0));
    }

    // P10-F9: counts only on stdout and stderr; --json never inside the Ecu folder or a git work tree.

    static (int Code, string Out, string Err) Command(params string[] args)
    {
        var (oldOut, oldErr) = (Console.Out, Console.Error);
        var (o, e) = (new StringWriter(), new StringWriter());
        Console.SetOut(o);
        Console.SetError(e);
        try { return (Program.Run(args, () => Stream.Null), o.ToString(), e.ToString()); }
        finally { Console.SetOut(oldOut); Console.SetError(oldErr); }
    }

    static readonly string[] Names = ["fix_ds2", "FIX_DS2", "IDENT", "STATUS", "STEUERN", "INITIALISIERUNG", "FS_LESEN"];

    static void AssertCountsOnly(string text)
    {
        foreach (var n in Names) Assert.DoesNotContain(n, text);
        Assert.DoesNotMatch(new Regex(@"\b12 0[45]\b|\b0B 03\b"), text);
    }

    [Fact]
    public void TheCommand_PrintsCountsOnly_AndWritesTheJsonBesideItsTarget()
    {
        var ecu = FixtureCopy("fix_ds2.prg", "fix_ds2i.prg");
        System.IO.File.WriteAllBytes(Path.Combine(ecu, "bad.prg"), [0x40, 0x45]);
        var outDir = TestFiles.EmptyDir();
        var json = Path.Combine(outDir, "ds2.json");

        var (code, stdout, stderr) = Command(["ds2", ecu, "--json", json, .. NoClock]);
        Assert.Equal(0, code);
        AssertCountsOnly(stdout + stderr);
        Assert.Contains("files", stdout);
        // M1: progress on stderr, counts only, so a stall shows at the desk.
        Assert.Contains("file 1 of 3", stderr);
        Assert.Contains("file 3 of 3", stderr);
        Assert.Equal(["ds2.json"], Directory.GetFiles(outDir).Select(Path.GetFileName)); // no temp file left
        var doc = JsonDocument.Parse(System.IO.File.ReadAllText(json));
        Assert.Equal(2, doc.RootElement.GetProperty("files").GetArrayLength());
        Assert.Contains("fix_ds2.prg", System.IO.File.ReadAllText(json)); // names go in the JSON only

        (code, stdout, stderr) = Command(["ds2", ecu, .. NoClock]);
        Assert.Equal(0, code);
        AssertCountsOnly(stdout + stderr);
    }

    [Fact]
    public void TheJson_IsRefusedInsideTheEcuFolder()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        var (code, stdout, stderr) = Command(["ds2", ecu, "--json", Path.Combine(ecu, "sub", "..", "ds2.json"), .. NoClock]);
        Assert.Equal(2, code);
        AssertCountsOnly(stdout + stderr);
        Assert.Equal(["fix_ds2.prg"], Directory.GetFiles(ecu).Select(Path.GetFileName));
    }

    [Fact]
    public void TheJson_IsRefusedInsideAGitWorkTree()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        foreach (var asFile in new[] { false, true })
        {
            var tree = TestFiles.EmptyDir();
            if (asFile) System.IO.File.WriteAllText(Path.Combine(tree, ".git"), "gitdir: elsewhere\n");
            else Directory.CreateDirectory(Path.Combine(tree, ".git"));
            var deep = Path.Combine(tree, "a", "b");
            Directory.CreateDirectory(deep);
            var (code, stdout, stderr) = Command(["ds2", ecu, "--json", Path.Combine(deep, "ds2.json"), .. NoClock]);
            Assert.Equal(2, code);
            AssertCountsOnly(stdout + stderr);
            Assert.Empty(Directory.GetFiles(deep));
        }
    }

    [Fact] // M2: a link as --json, or a link above it, is followed before the Ecu check
    public void TheJson_IsRefusedThroughALinkIntoTheEcuFolder()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        var outDir = TestFiles.EmptyDir();
        var fileLink = Path.Combine(outDir, "ds2.json");
        System.IO.File.CreateSymbolicLink(fileLink, Path.Combine(ecu, "ds2.json")); // dangling, into the folder
        var dirLink = Path.Combine(outDir, "into");
        Directory.CreateSymbolicLink(dirLink, ecu);
        foreach (var json in new[] { fileLink, Path.Combine(dirLink, "ds2.json") })
        {
            var (code, stdout, stderr) = Command(["ds2", ecu, "--json", json, .. NoClock]);
            Assert.Equal(2, code);
            AssertCountsOnly(stdout + stderr);
            Assert.Equal(["fix_ds2.prg"], Directory.GetFiles(ecu).Select(Path.GetFileName));
        }
    }

    [Fact] // M2: a relative --json is taken from the working folder
    public void ARelativeJson_IsCheckedAndWrittenAsItsFullPath()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        var inside = Path.GetRelativePath(Environment.CurrentDirectory, Path.Combine(ecu, "ds2.json"));
        Assert.Equal(2, Command(["ds2", ecu, "--json", inside, .. NoClock]).Code);
        Assert.Equal(["fix_ds2.prg"], Directory.GetFiles(ecu).Select(Path.GetFileName));

        var outside = Path.Combine(TestFiles.EmptyDir(), "ds2.json");
        Assert.Equal(0, Command(["ds2", ecu, "--json", Path.GetRelativePath(Environment.CurrentDirectory, outside), .. NoClock]).Code);
        Assert.True(System.IO.File.Exists(outside));
    }

    [Fact] // M2
    public void AJsonWhoseFolderIsMissing_IsExit1_AndNothingIsWritten()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        var outDir = TestFiles.EmptyDir();
        var (code, stdout, stderr) = Command(["ds2", ecu, "--json", Path.Combine(outDir, "missing", "ds2.json"), .. NoClock]);
        Assert.Equal(1, code);
        AssertCountsOnly(stdout + stderr);
        Assert.Empty(Directory.GetFileSystemEntries(outDir));
    }

    [Fact] // M2: written beside, then renamed: a second name of the old file keeps the old bytes
    public void TheJson_ReplacesItsTargetByARename_NotByWritingIntoIt()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        var outDir = TestFiles.EmptyDir();
        var json = Path.Combine(outDir, "ds2.json");
        var other = Path.Combine(outDir, "other-name");
        System.IO.File.WriteAllText(json, "old");
        using (var ln = System.Diagnostics.Process.Start("/bin/ln", [json, other])!) { ln.WaitForExit(); Assert.Equal(0, ln.ExitCode); }

        Assert.Equal(0, Command(["ds2", ecu, "--json", json, .. NoClock]).Code);
        Assert.Equal("old", System.IO.File.ReadAllText(other));
        Assert.StartsWith("{", System.IO.File.ReadAllText(json));
        Assert.Equal(["ds2.json", "other-name"], Directory.GetFiles(outDir).Select(Path.GetFileName).Order(StringComparer.Ordinal));
    }

    // P10-R6: a stopped run is not lost; conflicts are over every row; the bytes are the same.

    [Fact]
    public void AFileThatThrows_IsLeftOut_AndTheCensusGoesOn()
    {
        var dir = FixtureCopy("fix_ds2.prg", "fix_ds2i.prg");
        Ds2Census.BeforeFile = name => { if (name == "fix_ds2.prg") throw new InvalidOperationException("a listing, run or dispose that throws"); };
        try
        {
            var r = Census(dir);
            Assert.Equal("fix_ds2i.prg", Assert.Single(r.Files).File);
            Assert.Equal(new Ds2LeftOut("fix_ds2.prg", "failed"), Assert.Single(r.LeftOut));
            Assert.Equal(1, Tally(r, "left out: failed"));
        }
        finally { Ds2Census.BeforeFile = null; }
    }

    [Fact]
    public void APartialFileBesideTheJson_IsUsedOnlyWithResume()
    {
        var ecu = FixtureCopy("fix_ds2.prg");
        var outDir = TestFiles.EmptyDir();
        var json = Path.Combine(outDir, "ds2.json");
        var partial = json + ".partial.jsonl";
        System.IO.File.WriteAllText(partial, "kept\n");
        var (code, stdout, stderr) = Command(["ds2", ecu, "--json", json, .. NoClock]);
        Assert.Equal(2, code);
        AssertCountsOnly(stdout + stderr);
        Assert.Equal("kept\n", System.IO.File.ReadAllText(partial)); // never overwritten silently
        Assert.False(System.IO.File.Exists(json));

        // A partial file that is a link is refused, as --json's own links are.
        System.IO.File.Delete(partial);
        System.IO.File.CreateSymbolicLink(partial, Path.Combine(ecu, "x.partial.jsonl"));
        Assert.Equal(2, Command(["ds2", ecu, "--json", json, "--resume", .. NoClock]).Code);
        Assert.Equal(["fix_ds2.prg"], Directory.GetFiles(ecu).Select(Path.GetFileName));

        // --resume needs --json.
        Assert.Equal(2, Command(["ds2", ecu, "--resume", .. NoClock]).Code);
    }

    [Fact]
    public void Resume_SkipsWhatThePartialHolds_DropsACutLine_AndGivesOneRunsBytes()
    {
        var ecu = FixtureCopy("fix_ds2i.prg", "fix_ds2x.prg");
        var whole = Path.Combine(TestFiles.EmptyDir(), "ds2.json");
        Assert.Equal(0, Command(["ds2", ecu, "--json", whole, .. NoClock]).Code);

        // A stop after fix_ds2i.prg, during the write of fix_ds2x.prg's line.
        var json = Path.Combine(TestFiles.EmptyDir(), "ds2.json");
        var partial = json + ".partial.jsonl";
        var first = Assert.Single(Census(ecu, "fix_ds2i.prg").Files);
        System.IO.File.WriteAllText(partial, Ds2Census.PartialLine(first) + "\n" + "{\"file\":{\"file\":\"fix_ds2x.prg\",\"par");

        var (code, stdout, stderr) = Command(["ds2", ecu, "--json", json, "--resume", .. NoClock]);
        Assert.Equal(0, code);
        AssertCountsOnly(stdout + stderr);
        Assert.DoesNotContain("file 1 of 2", stderr); // fix_ds2i.prg is not run again
        Assert.Contains("file 2 of 2", stderr);      // fix_ds2x.prg is, its cut line dropped
        Assert.False(System.IO.File.Exists(partial));
        // Conflicts over every row: fix_ds2i's IDENT (resumed) against fix_ds2x's STEUERN_IDENT (new).
        Assert.Equal(System.IO.File.ReadAllBytes(whole), System.IO.File.ReadAllBytes(json));
        var c = JsonDocument.Parse(System.IO.File.ReadAllText(json)).RootElement.GetProperty("conflicts").EnumerateArray()
            .Single(c => c.GetProperty("data").GetString() == "00");
        Assert.Equal("fix_ds2x.prg:STEUERN_IDENT", Assert.Single(c.GetProperty("otherJobs").EnumerateArray()).GetString());
    }

    [Fact]
    public void ARunOverPartOfTheFolder_SaysItsConflictsAreAmongTheFilesRun()
    {
        var ecu = FixtureCopy("fix_ds2.prg", "fix_ds2i.prg");
        var part = Command(["ds2", ecu, "--only", "fix_ds2.prg", .. NoClock]).Out;
        Assert.Contains("  conflicts, among the files run only (--only)", part);
        Assert.Contains("  possible conflicts with an other job that is not constant, among the files run only (--only)", part);
        var all = Command(["ds2", ecu, .. NoClock]).Out;
        Assert.Matches(new Regex(@"\d  conflicts\n"), all);
    }

    /// reference/harness/census's own build of the census, beside this test project's.
    static string CensusDll()
    {
        var dll = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory.Replace("census.Tests", "census"), "census.dll"));
        Assert.True(System.IO.File.Exists(dll), dll);
        return dll;
    }

    static async Task Until(Func<bool> done, string what)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromMinutes(2);
        while (!done())
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException(what);
            await Task.Delay(100);
        }
    }

    /// The census as a process, stopped while a run waits for ever. Ctrl-C (SIGINT) and SIGTERM take
    /// one path; the test sends SIGTERM, because a child can inherit SIGINT ignored (a background
    /// job of a non-interactive shell), and .NET then keeps it ignored.
    [Fact]
    public async Task AStop_KeepsThePartialFile_LeavesNoTempCopy_AndResumeFinishes()
    {
        var ecu = FixtureCopy("fix_ds2.prg", "fix_ds2w.prg");
        var json = Path.Combine(TestFiles.EmptyDir(), "ds2.json");
        var partial = json + ".partial.jsonl";
        var tmp = TestFiles.EmptyDir();
        var start = new ProcessStartInfo(Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet")
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var a in new[] { CensusDll(), "ds2", ecu, "--json", json, "--run-seconds", "0" }) start.ArgumentList.Add(a);
        start.Environment["TMPDIR"] = tmp + "/";
        using var census = Process.Start(start)!;
        var stdout = census.StandardOutput.ReadToEndAsync();
        var stderr = census.StandardError.ReadToEndAsync();
        try
        {
            // fix_ds2.prg's row is written; fix_ds2w.prg's second run then waits for ever (no clock).
            await Until(() => System.IO.File.Exists(partial) && System.IO.File.ReadAllText(partial).Count(ch => ch == '\n') == 1, "the first row");
            using (var kill = Process.Start("/bin/kill", ["-TERM", census.Id.ToString(System.Globalization.CultureInfo.InvariantCulture)])!)
                await kill.WaitForExitAsync();
            await census.WaitForExitAsync().WaitAsync(TimeSpan.FromMinutes(2));
        }
        finally { if (!census.HasExited) census.Kill(); }
        Assert.Equal(143, census.ExitCode); // 128 + SIGTERM
        AssertCountsOnly(await stdout + await stderr);
        Assert.Single(System.IO.File.ReadAllLines(partial));
        Assert.False(System.IO.File.Exists(json));
        Assert.Empty(Directory.GetFileSystemEntries(tmp)); // no BESTDIS copy left

        // With a clock, the wait is cut and the run finishes from the partial file.
        var (code, _, err) = Command(["ds2", ecu, "--json", json, "--resume", "--run-seconds", "5"]);
        Assert.Equal(0, code);
        Assert.DoesNotContain("file 1 of 2", err);
        Assert.False(System.IO.File.Exists(partial));
        Assert.Equal(2, JsonDocument.Parse(System.IO.File.ReadAllText(json)).RootElement.GetProperty("files").GetArrayLength());
    }

    // P10-F10: the file walk opens no link and no empty file.

    [Fact]
    public void ALinkOrAnEmptyFile_IsLeftOutNotOpened()
    {
        var dir = FixtureCopy("fix_ds2.prg");
        System.IO.File.CreateSymbolicLink(Path.Combine(dir, "link.prg"), Path.Combine(FixtureEcu(), "fix_ds2i.prg"));
        System.IO.File.WriteAllBytes(Path.Combine(dir, "empty.prg"), []);
        var r = Census(dir);
        Assert.Equal("fix_ds2.prg", Assert.Single(r.Files).File);
        Assert.Equal([new Ds2LeftOut("empty.prg", "not_a_file"), new Ds2LeftOut("link.prg", "not_a_file")], r.LeftOut);
    }
}
