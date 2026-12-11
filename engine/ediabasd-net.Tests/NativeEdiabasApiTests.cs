using EdiabasAgent.Core;
using EdiabasLib;
using EdiabasLib.Native;
using EdiabasLib.Native.Tests;

namespace Ediabasd.Tests;

public sealed class NativeEdiabasApiTests : IDisposable
{
    readonly Recordings _rec = new();

    public void Dispose() => _rec.Dispose();

    static int Wait(NativeEdiabasApi api, int timeoutMs = 10_000)
    {
        var until = Environment.TickCount64 + timeoutMs;
        int s;
        while ((s = api.State()) == ApiState.Busy)
        {
            if (Environment.TickCount64 > until) throw new TimeoutException("job still busy");
            Thread.Sleep(5);
        }
        return s;
    }

    NativeEdiabasApi Api(CableFactory cables, IRefusalLatch? latch = null, Func<string?>? cableBusy = null) =>
        new(TestPaths.UpstreamTestEcu, cables.Make, new NoVariantCache(), traceDir: null, latch ?? new MemoryLatch(), cableBusy ?? NotBusy);

    static string? NotBusy() => null;

    static readonly KlineRefusal ClearFaultsRefused = new("send", "service", 0x010Fu, "83 12 F1 14 FF FF 98", 7);

    CableFactory EmptyReplay() =>
        new(() => LiveCable.Replay(_rec.Empty()));

    static List<string> JobNames(NativeEdiabasApi api)
    {
        Assert.True(api.ResultSets(out var n));
        var names = new List<string>();
        for (var s = 1; s <= n; s++)
        {
            if (api.ResultText("JOBNAME", s, out var name)) names.Add(name);
        }
        return names;
    }

    [Fact]
    public void OfflineJobs_ListsJobs()
    {
        var cables = EmptyReplay();
        using var api = Api(cables);
        Assert.True(api.TryLoad(out _));
        Assert.True(api.Init());
        api.Job("cmd_test2", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Contains("TEST_IFACE_FLAGS", JobNames(api));
        api.End();
        Assert.Equal(0, cables.Calls);
    }

    [Fact]
    public void LiveJob_RunsOnLiveInstance()
    {
        var cables = EmptyReplay();
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Equal(1, cables.Calls);

        // The same job straight on EdiabasNet gives the same sets.
        using var direct = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, new OfflineInterface(), noInitForVJobs: false);
        direct.ResolveSgbdFile("cmd_test1");
        direct.ExecuteJob("TEST_MATH");
        Assert.True(api.ResultSets(out var n));
        Assert.Equal(direct.ResultSets.Count - 1, n);
        for (var s = 0; s <= n; s++)
        {
            Assert.True(api.ResultNumber(s, out var count));
            Assert.Equal(direct.ResultSets[s].Count, count);
        }
        api.End();
    }

    [Fact]
    public void LiveInstance_RunsInit_OfflineDoesNot()
    {
        using var api = Api(EmptyReplay());
        Assert.True(api.Init());
        api.Job("cmd_test1", "TEST_MATH", "", "");
        Wait(api);
        api.Job("cmd_test1", "_JOBS", "", "");
        Wait(api);
        Assert.False(api.LiveNoInitForVJobs);
        Assert.True(api.OfflineNoInitForVJobs);
    }

    [Fact]
    public void GateRefusal_FailsJobEvenWhenMasked()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()) { Reason = KlineReason.GateRefused });
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.GateRefused, api.ErrorCode());
    }

    // No upstream test job fails through the interface: TEST_IFACE_FLAGS traps every interface
    // error and ends ready. So the reason-to-code rules are tested on their own.

    [Theory]
    [InlineData(KlineReason.NoDevice, NativeErrorCodes.NoDevice)]
    [InlineData(KlineReason.Locked, NativeErrorCodes.Locked)]
    [InlineData(KlineReason.NotFtdi, NativeErrorCodes.NotFtdi)]
    [InlineData(KlineReason.Permission, NativeErrorCodes.Permission)]
    public void ConnectReason_ReplacesIfh0018(KlineReason reason, int expected)
    {
        var m = NativeEdiabasApi.MapCableReason(ApiState.Error, 28, "IFH-0018: INITIALIZATION ERROR", reason);
        Assert.Equal(ApiState.Error, m.State);
        Assert.Equal(expected, m.Code);
        Assert.Contains("IFH-0018", m.Text);
        Assert.Contains("libkline", m.Text);
    }

    [Fact]
    public void GateRefused_FailsAReadyJob()
    {
        var m = NativeEdiabasApi.MapCableReason(ApiState.Ready, 0, "", KlineReason.GateRefused);
        Assert.Equal(ApiState.Error, m.State);
        Assert.Equal(NativeErrorCodes.GateRefused, m.Code);
    }

    [Fact]
    public void Ifh0003_WithNoReason_IsEchoMismatch()
    {
        var m = NativeEdiabasApi.MapCableReason(ApiState.Error, 13, "IFH-0003: DATATRANSMISSION TO CONTROLUNIT DISTURBED", KlineReason.Ok);
        Assert.Equal(NativeErrorCodes.EchoMismatch, m.Code);
    }

    [Fact]
    public void Ifh0003_WithReplayMismatch_StaysEdiabasError()
    {
        var m = NativeEdiabasApi.MapCableReason(ApiState.Error, 13, "IFH-0003", KlineReason.ReplayMismatch);
        Assert.Equal(13, m.Code);
    }

    [Fact]
    public void ReadyJob_WithConnectReason_StaysReady()
    {
        // EDIABAS behaviour: an SGBD that traps the error and ends ready is ready.
        var m = NativeEdiabasApi.MapCableReason(ApiState.Ready, 0, "", KlineReason.NoDevice);
        Assert.Equal(ApiState.Ready, m.State);
        Assert.Equal(0, m.Code);
    }

    [Fact]
    public void MaskedInterfaceJob_OnMissingCable_EndsReady()
    {
        var cables = new CableFactory(() => LiveCable.Device("/dev/does-not-exist", recordDir: null));
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Equal(KlineReason.NoDevice, cables.Last!.Reason);
    }

    [Fact]
    public void Break_CancelsCable()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface { BlockOnTransmit = true }));
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Thread.Sleep(200);
        Assert.Equal(ApiState.Busy, api.State());
        var start = Environment.TickCount64;
        api.Break();
        var state = Wait(api, 2000);
        Assert.True(Environment.TickCount64 - start < 2000);
        Assert.Contains(state, new[] { ApiState.Break, ApiState.Error });
        Assert.Equal(1, ((FakeCable)cables.Last!).CancelCount);
    }

    [Fact]
    public void ACableReason_IsForgottenBeforeTheNextJob()
    {
        // One cable serves every job of a request: job 1's failure must not be job 2's.
        var iface = new FakeInterface();
        var cables = new CableFactory(() => new FakeCable(iface));
        using var api = Api(cables);
        Assert.True(api.Init());
        iface.Transmitting = () => ((FakeCable)cables.Last!).Reason = KlineReason.Cancelled;
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        Assert.Equal(KlineReason.Cancelled, cables.Last!.Reason);

        KlineReason? seen = null;
        iface.Transmitting = () => seen ??= cables.Last!.Reason;
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        Assert.Equal(1, cables.Calls);
        Assert.Equal(KlineReason.Ok, seen);
        Assert.Equal(KlineReason.Ok, cables.Last!.Reason);
    }

    [Fact]
    public void AFailureEdiabasHasNoTextFor_GivesTheExceptionsMessage()
    {
        var iface = new FakeInterface
        {
            Transmitting = () => throw new EdiabasNet.EdiabasNetException("the fake interface failed", EdiabasNet.ErrorCodes.EDIABAS_ERR_NONE),
        };
        using var api = Api(new CableFactory(() => new FakeCable(iface)));
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal("the fake interface failed", api.ErrorText());
    }

    [Fact]
    public void JobComments_ForAJobDescribedInLowerCase_AreFound()
    {
        using var ecu = new MixedCaseSgbd();
        using var api = new NativeEdiabasApi(ecu.EcuPath, EmptyReplay().Make, new NoVariantCache(), traceDir: null, new MemoryLatch(), NotBusy);
        Assert.True(api.Init());
        api.Job("cmd_test2", "_JOBCOMMENTS", "INITIALISIERUNG", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out var n));
        Assert.True(n >= 1);
        Assert.True(api.ResultText("JOBCOMMENT0", 1, out var first));
        Assert.Equal("Initialisierung", first);
        api.End();
    }

    [Fact]
    public void Describe_NeverCreatesLiveCable()
    {
        var cables = EmptyReplay();
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test1", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.Job("cmd_test1", "_JOBCOMMENTS", "TEST_MATH", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.End();
        Assert.Equal(0, cables.Calls);
    }

    [Fact]
    public void End_DisposesTheLiveCable()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()));
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test1", "TEST_MATH", "", "");
        Wait(api);
        api.End();
        Assert.True(((FakeCable)cables.Last!).Disposed);
    }

    [Fact]
    public void Init_RefusesANamedInterface_TheNativeEngineHasNone()
    {
        using var api = new NativeEdiabasApi(Path.GetTempPath(), () => throw new InvalidOperationException("no cable in this test"), new VariantCache(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N") + ".json")), null, new MemoryLatch(), NotBusy);
        Assert.False(api.Init("GATE:OBD"));
        Assert.True(api.Init(null));
    }

    // ---- the refusal latch ----

    [Fact]
    public void ARefusedFrame_SetsTheLatch_WithEcuJobAndFrame()
    {
        var latch = new MemoryLatch();
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()) { Reason = KlineReason.GateRefused, Refusal = ClearFaultsRefused });
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        var info = latch.Current;
        Assert.NotNull(info);
        Assert.Equal(("CMD_TEST1", "TEST_MATH", "send", "service", "010F"), (info.Ecu, info.Job, info.What, info.Reason, info.Concept));
        Assert.Equal("83 12 F1 14 FF FF 98", info.Frame);
        Assert.Equal(7, info.FrameLength);
        Assert.Matches(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", info.At);

        // Ending the request finds the same refusal on the cable: the first one is kept.
        api.End();
        Assert.Equal("TEST_MATH", latch.Current!.Job);
    }

    [Fact]
    public void ASendLibklineCannotRecord_FailsTheJobAsFrameRefused_LatchesItsOwnReason_AndNothingMoreIsSent()
    {
        // As the Zig engine's "sent: a send libkline cannot log ..." (README D73): the cable
        // latches on not_recorded as KlineTransport does (its own test:
        // SendPastTheSentLogsCap_IsNotRecorded_AndNothingIsSent); the job answers 9005 with
        // "(libkline: not_recorded)", the latch says a send refused for not_recorded with no
        // frame, and the next request opens nothing.
        var latch = new MemoryLatch();
        var iface = new FakeInterface();
        var cables = new CableFactory(() => new FakeCable(iface) { Opens = 1 });
        iface.Transmitting = () =>
        {
            var cable = (FakeCable)cables.Last!;
            if (cable.Reason != KlineReason.NotRecorded) cable.Refuse(new KlineRefusal("send", "not_recorded", null, "", 0), KlineReason.NotRecorded);
        };
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.GateRefused, api.ErrorCode());
        Assert.EndsWith("(libkline: not_recorded)", api.ErrorText());
        Assert.Equal(KlineReason.NotRecorded, cables.Last!.Reason);
        var info = latch.Current;
        Assert.NotNull(info);
        Assert.Equal(("cmd_test2", "TEST_IFACE_FLAGS", "send", "not_recorded", null, "", 0),
            (info.Ecu, info.Job, info.What, info.Reason, info.Concept, info.Frame, info.FrameLength));
        api.End();
        // Nothing was written, so nothing is listed; a session was opened.
        Assert.Equal((true, true, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
        Assert.Equal("TEST_IFACE_FLAGS", latch.Current!.Job);

        // The next request is refused at the latch, before any cable is made.
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.GateRefused, api.ErrorCode());
        api.End();
        Assert.Equal(1, cables.Calls);
    }

    [Fact]
    public void ARefusalWithNoDetail_LatchesAnUnknownSend()
    {
        var latch = new MemoryLatch();
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()) { Reason = KlineReason.GateRefused });
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Wait(api);
        Assert.Equal(("send", "unknown", null, "", 0), (latch.Current!.What, latch.Current.Reason, latch.Current.Concept, latch.Current.Frame, latch.Current.FrameLength));
    }

    [Fact]
    public void AJobWithNoRefusal_LeavesTheLatchClear()
    {
        var latch = new MemoryLatch();
        using var api = Api(new CableFactory(() => new FakeCable(new FakeInterface())), latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Wait(api);
        api.End();
        Assert.Null(latch.Current);
    }

    [Fact]
    public void WhenLatched_ALiveJob_FailsWithoutCreatingACable()
    {
        var latch = new MemoryLatch();
        latch.Set(RefusalLatchTests.Info());
        var cables = EmptyReplay();
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, api.State());
        Assert.Equal(NativeErrorCodes.GateRefused, api.ErrorCode());
        Assert.Contains("ediabasd unlatch", api.ErrorText());
        Assert.Equal(0, cables.Calls);
        api.End();
    }

    [Fact]
    public void WhenLatched_AnOfflineJob_StillRuns()
    {
        var latch = new MemoryLatch();
        latch.Set(RefusalLatchTests.Info());
        var cables = EmptyReplay();
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("cmd_test2", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Contains("TEST_IFACE_FLAGS", JobNames(api));
        Assert.Equal(0, cables.Calls);
    }

    /// A cable whose gate refuses something only when the live instance closes (the SGBD's ENDE).
    static CableFactory RefusesAtClose() => new(() =>
    {
        var iface = new FakeInterface();
        var cable = new FakeCable(iface);
        iface.Disposing = () =>
        {
            Assert.False(cable.Disposed);
            cable.Reason = KlineReason.GateRefused;
            cable.Refusal = ClearFaultsRefused;
        };
        return cable;
    });

    [Fact]
    public void ARefusalDuringEnde_SetsTheLatch()
    {
        var latch = new MemoryLatch();
        var cables = RefusesAtClose();
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Null(latch.Current);
        api.End();
        Assert.Equal(("CMD_TEST1", "ENDE", "service"), (latch.Current?.Ecu, latch.Current?.Job, latch.Current?.Reason));
        Assert.True(((FakeCable)cables.Last!).Disposed);
    }

    [Fact]
    public void ARefusalDuringEnde_IsLatched_AndTheCableClosed_EvenWhenClosingTheInstanceThrows()
    {
        var latch = new MemoryLatch();
        var cables = new CableFactory(() =>
        {
            var iface = new FakeInterface();
            var cable = new FakeCable(iface);
            iface.Disposing = () =>
            {
                cable.Reason = KlineReason.GateRefused;
                cable.Refusal = ClearFaultsRefused;
                throw new IOException("the transport failed to close");
            };
            return cable;
        });
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Throws<IOException>(api.End);
        Assert.Equal("ENDE", latch.Current?.Job);
        Assert.True(((FakeCable)cables.Last!).Disposed);
    }

    [Fact]
    public void ARefusalWhenInitClosesTheLastInstance_SetsTheLatch()
    {
        var latch = new MemoryLatch();
        using var api = Api(RefusesAtClose(), latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Wait(api);
        Assert.True(api.Init());
        Assert.Equal("ENDE", latch.Current?.Job);
    }

    [Fact]
    public void ARefusalWhenTheApiIsDisposed_SetsTheLatch()
    {
        var latch = new MemoryLatch();
        var api = Api(RefusesAtClose(), latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Wait(api);
        api.Dispose();
        Assert.Equal("ENDE", latch.Current?.Job);
    }

    [Fact]
    public void ADisposeRightAfterTheJobEnds_StillRunsEnde()
    {
        // The worker's thread outlives the job's final state by a moment. A Dispose in that
        // window, once the caller has seen the job end, must still run ENDE and latch.
        var latch = new MemoryLatch();
        var api = Api(RefusesAtClose(), latch);
        api.AfterJobForTests = () => Thread.Sleep(200);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.Dispose();
        Assert.Equal("ENDE", latch.Current?.Job);
    }

    [Fact]
    public void LatchIfRefused_LatchesFromTheCableOfAJobStillRunning()
    {
        var latch = new MemoryLatch();
        var cables = new CableFactory(() => new FakeCable(new FakeInterface { BlockOnTransmit = true }));
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST2", "TEST_IFACE_FLAGS", "", "");
        Thread.Sleep(200);
        Assert.Equal(ApiState.Busy, api.State());
        api.LatchIfRefused();
        Assert.Null(latch.Current);
        var cable = (FakeCable)cables.Last!;
        cable.Reason = KlineReason.GateRefused;
        cable.Refusal = ClearFaultsRefused;
        api.LatchIfRefused();
        Assert.Equal(("CMD_TEST2", "TEST_IFACE_FLAGS"), (latch.Current?.Ecu, latch.Current?.Job));
        api.Break();
        Wait(api, 2000);
    }

    [Fact]
    public void ARefusal_SetsTheLatch_WhileTheJobIsStillRunning()
    {
        // A kill before the job ends (the Mac's 75 s drop) must still leave the latch.
        var latch = new MemoryLatch();
        var cables = new CableFactory(() =>
        {
            var iface = new FakeInterface { BlockOnTransmit = true };
            var cable = new FakeCable(iface);
            iface.Transmitting = () => cable.Refuse(ClearFaultsRefused);
            return cable;
        });
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST2", "TEST_IFACE_FLAGS", "", "");
        var until = Environment.TickCount64 + 5000;
        while (latch.Current == null && Environment.TickCount64 < until) Thread.Sleep(5);
        Assert.Equal(ApiState.Busy, api.State());
        Assert.Equal(("CMD_TEST2", "TEST_IFACE_FLAGS", "send", "service"), (latch.Current?.Ecu, latch.Current?.Job, latch.Current?.What, latch.Current?.Reason));
        Assert.Equal("83 12 F1 14 FF FF 98", latch.Current?.Frame);
        api.Break();
        Assert.Equal(ApiState.Error, Wait(api, 2000));
        Assert.Equal(NativeErrorCodes.GateRefused, api.ErrorCode());
    }

    [Fact]
    public void ARefusalDuringEnde_SetsTheLatch_BeforeTheInstanceHasClosed()
    {
        var latch = new MemoryLatch();
        LatchInfo? whileClosing = null;
        var cables = new CableFactory(() =>
        {
            var iface = new FakeInterface();
            var cable = new FakeCable(iface);
            iface.Disposing = () =>
            {
                cable.Refuse(ClearFaultsRefused);
                whileClosing = latch.Current;
            };
            return cable;
        });
        using var api = Api(cables, latch);
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.End();
        Assert.Equal(("CMD_TEST1", "ENDE"), (whileClosing?.Ecu, whileClosing?.Job));
    }

    // ---- another process has the cable open ----

    const string ScreenHolds = "screen (pid 4242) has the cable open; close it first.";

    [Fact]
    public void AHeldCable_FailsTheLiveJob_AsCableInUse_WithoutOpeningIt()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()));
        var asked = 0;
        using var api = Api(cables, cableBusy: () => { asked++; return ScreenHolds; });
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, api.State());
        Assert.Equal(NativeErrorCodes.Locked, api.ErrorCode());
        Assert.Contains("screen (pid 4242)", api.ErrorText());
        Assert.Equal(ScreenHolds, api.ErrorText());
        Assert.Equal(0, cables.Calls);
        Assert.Equal(1, asked);
        Assert.False(api.ResultSets(out _));

        var failure = EdiabasErrorMap.Failure(api.ErrorCode(), api.ErrorText());
        Assert.Equal(ApiErrors.CableInUse, failure.Error.Code);
        Assert.Contains(ScreenHolds, failure.Error.Message);
        api.End();
    }

    [Fact]
    public void AHeldCable_DoesNotStopAnOfflineJob()
    {
        var cables = EmptyReplay();
        var asked = 0;
        using var api = Api(cables, cableBusy: () => { asked++; return ScreenHolds; });
        Assert.True(api.Init());
        api.Job("cmd_test2", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Contains("TEST_IFACE_FLAGS", JobNames(api));
        Assert.Equal(0, asked);
        Assert.Equal(0, cables.Calls);
    }

    [Fact]
    public void TheHolders_AreAskedOnlyBeforeTheRequestCreatesTheCable()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()));
        var asked = 0;
        using var api = Api(cables, cableBusy: () => { asked++; return asked == 1 ? null : ScreenHolds; });
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Equal(1, asked);
        Assert.Equal(1, cables.Calls);

        // A new request asks again before it creates its own cable.
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(NativeErrorCodes.Locked, api.ErrorCode());
        Assert.Equal(2, asked);
        Assert.Equal(1, cables.Calls);
        api.End();
    }

    [Fact]
    public void WhenLatched_TheHoldersAreNotAsked()
    {
        var latch = new MemoryLatch();
        latch.Set(RefusalLatchTests.Info());
        var asked = 0;
        using var api = Api(EmptyReplay(), latch, () => { asked++; return ScreenHolds; });
        Assert.True(api.Init());
        api.Job("CMD_TEST1", "TEST_MATH", "", "");
        Assert.Equal(NativeErrorCodes.GateRefused, api.ErrorCode());
        Assert.Equal(0, asked);
    }

    // ---- what a request sent (S5) -------------------------------------------------------------

    static readonly KlineSentFrame IdentSent = new(0x010Fu, [0x82, 0x12, 0xF1, 0x1A, 0x80, 0x1F], KlineSentStatus.Sent);

    [Fact]
    public void LastSent_IsTheCablesFrames_InOrder_OnceTheRequestEnds()
    {
        var cables = new CableFactory(() => new FakeCable(new FakeInterface())
        {
            Opens = 1,
            Sent = [IdentSent, new(null, [0x83, 0x12, 0xF1], KlineSentStatus.Failed), IdentSent with { Status = KlineSentStatus.Cancelled }],
        });
        using var api = Api(cables);
        api.ForgetSent();
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        api.End();
        var sent = api.LastSent;
        Assert.True(sent.Live);
        Assert.True(sent.Complete);
        Assert.Equal(
            [new SentFrame(0x010Fu, "82 12 F1 1A 80 1F", "sent"), new SentFrame(null, "83 12 F1", "failed"), new SentFrame(0x010Fu, "82 12 F1 1A 80 1F", "cancelled")],
            sent.Frames);
        Assert.Equal(1, cables.Calls);
    }

    [Fact]
    public void LastSent_IsNothing_BeforeInit_AndForARequestWithNoLiveJob()
    {
        var cables = EmptyReplay();
        using var api = Api(cables);
        api.ForgetSent();
        Assert.Equal((false, true, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
        Assert.True(api.Init());
        api.Job("cmd_test2", "_JOBS", "", "");
        Wait(api);
        api.End();
        Assert.Equal((false, true, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
        Assert.Equal(0, cables.Calls);
    }

    [Fact]
    public void LastSent_ForARequestWhoseCableNeverOpened_IsNotLive()
    {
        // A replay with no file: the open fails as no device, so no session was opened.
        var cables = new CableFactory(() => LiveCable.Replay(Path.Combine(_rec.Dir, "missing.jsonl")));
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        api.End();
        Assert.Equal(1, cables.Calls);
        Assert.Equal((false, true, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
    }

    [Fact]
    public void LastSent_OnAReplay_ListsTheFramesLibklineLogged()
    {
        // The empty replay answers no send: each frame the SGBD hands to the cable is logged as
        // failed (a replay mismatch), and the session was opened.
        var cables = EmptyReplay();
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        api.End();
        var sent = api.LastSent;
        Assert.True(sent.Live);
        Assert.True(sent.Complete);
        Assert.NotEmpty(sent.Frames);
        Assert.All(sent.Frames, f => Assert.Matches("^[0-9A-F]{2}( [0-9A-F]{2})*$", f.Hex));
        Assert.Equal("failed", sent.Frames[0].Status);
    }

    [Fact]
    public void LastSent_OfARequestThatDidNotEnd_IsNotComplete()
    {
        // A job that never stopped: End is never called (the service poisons the request), so
        // what it sent cannot be read.
        var cables = new CableFactory(() => new FakeCable(new FakeInterface { BlockOnTransmit = true }) { Opens = 1, Sent = [IdentSent] });
        using var api = Api(cables);
        api.ForgetSent();
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        var until = Environment.TickCount64 + 5000;
        while (cables.Last == null || api.State() != ApiState.Busy)
        {
            Assert.True(Environment.TickCount64 < until, "the job never started");
            Thread.Sleep(5);
        }

        Assert.Equal((true, false, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
        api.Break();
        Wait(api);
        // Stopped late, still no End: not complete.
        Assert.Equal((true, false, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
        // The next request starts afresh.
        api.ForgetSent();
        Assert.Equal((false, true, 0), (api.LastSent.Live, api.LastSent.Complete, api.LastSent.Frames.Count));
    }

    [Fact]
    public void LastSent_WhenTheCablesDisposeThrows_IsNotComplete_AndKeepsTheFramesItHas()
    {
        // Fail closed: a Dispose that throws may have left a session's frames uncopied.
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()) { Opens = 1, Sent = [IdentSent], ThrowOnDispose = true });
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        Assert.Throws<IOException>(api.End);
        var sent = api.LastSent;
        Assert.True(sent.Live);
        Assert.False(sent.Complete);
        Assert.Equal([new SentFrame(0x010Fu, "82 12 F1 1A 80 1F", "sent")], sent.Frames);
        Assert.True(((FakeCable)cables.Last!).Disposed);
    }

    [Fact]
    public void LastSent_PastTheFrameCap_OrACableMissingFrames_IsNotComplete()
    {
        var many = Enumerable.Repeat(IdentSent, SentRecord.MaxFrames + 1).ToList();
        var cables = new CableFactory(() => new FakeCable(new FakeInterface()) { Opens = 1, Sent = many });
        using var api = Api(cables);
        Assert.True(api.Init());
        api.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api);
        api.End();
        Assert.False(api.LastSent.Complete);
        Assert.Equal(SentRecord.MaxFrames, api.LastSent.Frames.Count);

        var short_ = new CableFactory(() => new FakeCable(new FakeInterface()) { Opens = 1, Sent = [IdentSent], SentComplete = false });
        using var api2 = Api(short_);
        Assert.True(api2.Init());
        api2.Job("cmd_test2", "TEST_IFACE_FLAGS", "", "");
        Wait(api2);
        api2.End();
        Assert.False(api2.LastSent.Complete);
        Assert.Single(api2.LastSent.Frames);
    }
}
