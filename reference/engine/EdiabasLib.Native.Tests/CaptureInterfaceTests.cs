using EdiabasLib.Native;

namespace EdiabasLib.Native.Tests;

public class CaptureInterfaceTests
{
    /// xawlen's array (EdOperations.cs:2783) is kept as given, a copy, whatever its length: the base
    /// class keeps only the first two of an array of two or more. Null until one is set.
    [Fact]
    public void CommAnswerLen_is_kept_as_given()
    {
        var cap = new CaptureInterface();
        using var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, cap, noInitForVJobs: true);
        Assert.Null(cap.LastCommAnswerLen);
        var given = new short[] { 1, -1, 7 };
        cap.CommAnswerLen = given;
        given[0] = 99;
        Assert.Equal(new short[] { 1, -1, 7 }, cap.LastCommAnswerLen);
        Assert.Equal(new short[] { 1, -1 }, cap.CommAnswerLen);
        cap.CommAnswerLen = [];
        Assert.Equal(Array.Empty<short>(), cap.LastCommAnswerLen);
        Assert.Equal(new short[] { 1, -1 }, cap.CommAnswerLen);
    }

    [Fact] // cmd_test2's TEST_IFACE_FLAGS sets BMW-FAST 115200 (cmd_test2.b2v:5331)
    public void CapturesXsetparFromTestIfaceFlags()
    {
        var cap = new CaptureInterface();
        using var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, cap, noInitForVJobs: true);
        ed.ResolveSgbdFile("cmd_test2");
        try { ed.ExecuteJob("TEST_IFACE_FLAGS"); } catch (Exception) { /* CaptureStop or job error after xsetpar */ }
        Assert.Equal(new uint[] { 0x010F, 115200, 1200, 20, 10, 2, 5000 }, cap.LastCommParameter);
    }

    [Fact]
    public void TestIfaceFlags_StopsAtTheFirstSend_AndRecordsIt()
    {
        var cap = new CaptureInterface();
        using var ed = EdiabasFactory.Create(TestPaths.UpstreamTestEcu, cap, noInitForVJobs: true);
        ed.ResolveSgbdFile("cmd_test2");
        var ex = Assert.ThrowsAny<Exception>(() => ed.ExecuteJob("TEST_IFACE_FLAGS"));
        Assert.Contains(Chain(ex), e => e is CaptureStopException);
        Assert.Equal(1, cap.ParameterSets);
        Assert.Contains("BatteryVoltage", cap.Calls);
        Assert.Equal("TransmitData", cap.Calls[^1]);
    }

    [Fact] // BMW INITs run xstopf before xsetpar; on K+DCAN it sends nothing (EdInterfaceObd.cs:2179-2222)
    public void StopFrequent_IsRecorded_AndDoesNotStop()
    {
        var cap = new CaptureInterface();
        cap.InterfaceConnect();
        Assert.True(cap.StopFrequent());
        Assert.Equal(new[] { "StopFrequent" }, cap.Calls);
    }

    [Fact]
    public void Connected_OnlyAfterInterfaceConnect()
    {
        var cap = new CaptureInterface();
        Assert.False(cap.Connected);
        Assert.True(cap.InterfaceConnect());
        Assert.True(cap.Connected);
    }

    static IEnumerable<Exception> Chain(Exception e) { for (; e != null; e = e.InnerException) yield return e; }
}
