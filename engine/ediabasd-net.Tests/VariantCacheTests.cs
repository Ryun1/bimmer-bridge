using System.Security.Cryptography;
using EdiabasAgent.Core;
using EdiabasLib.Native;
using EdiabasLib.Native.Tests;

namespace Ediabasd.Tests;

public sealed class VariantCacheTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("variants-").FullName;
    readonly Recordings _rec = new();

    public void Dispose()
    {
        _rec.Dispose();
        Directory.Delete(_dir, recursive: true);
    }

    string CachePath => Path.Combine(_dir, "state", "variants.json");

    [Fact]
    public void StoreThenLookup()
    {
        var c = new VariantCache(CachePath);
        c.Store("d_motor", "aa", "N62_TUE2");
        Assert.Equal("N62_TUE2", c.Lookup("D_MOTOR", "aa"));
    }

    [Fact]
    public void LookupWithAnotherHash_IsNull()
    {
        var c = new VariantCache(CachePath);
        c.Store("D_MOTOR", "aa", "N62_TUE2");
        Assert.Null(c.Lookup("D_MOTOR", "bb"));
    }

    [Fact]
    public void Reload_FromDisk()
    {
        new VariantCache(CachePath).Store("D_MOTOR", "aa", "N62_TUE2");
        Assert.Equal("N62_TUE2", new VariantCache(CachePath).Lookup("D_MOTOR", "aa"));
    }

    [Fact]
    public void CorruptFile_ReadsEmpty_AndIsReplacedOnStore()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(CachePath)!);
        File.WriteAllText(CachePath, "{not json");
        var c = new VariantCache(CachePath);
        Assert.Null(c.Lookup("D_MOTOR", "aa"));
        c.Store("D_MOTOR", "aa", "N62_TUE2");
        Assert.Equal("N62_TUE2", new VariantCache(CachePath).Lookup("D_MOTOR", "aa"));
    }

    [Fact]
    public void GroupsThatDifferOnlyInCase_ReadEmpty_AndAreReplacedOnStore()
    {
        // As the Zig engine reads it: two entries for one group are no answer rather than a guess.
        Directory.CreateDirectory(Path.GetDirectoryName(CachePath)!);
        File.WriteAllText(CachePath, "{\"d_motor\": {\"sha256\": \"aa\", \"variant\": \"A\"}, \"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"B\"}, \"OTHER\": {\"sha256\": \"aa\", \"variant\": \"C\"}}");
        var c = new VariantCache(CachePath);
        Assert.Null(c.Lookup("D_MOTOR", "aa"));
        Assert.Null(c.Lookup("OTHER", "aa"));
        c.Store("D_MOTOR", "aa", "N62_TUE2");
        Assert.Equal("N62_TUE2", new VariantCache(CachePath).Lookup("d_motor", "aa"));
    }

    [Theory]
    [InlineData("{\"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"A\"}, \"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"B\"}}")]
    [InlineData("{\"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"A\", \"variant\": \"B\"}}")]
    [InlineData("{\"d_motor\": null, \"D_MOTOR\": {\"sha256\": \"aa\", \"variant\": \"A\"}}")]
    public void AKeyGivenTwice_ReadsEmpty(string text)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(CachePath)!);
        File.WriteAllText(CachePath, text);
        Assert.Null(new VariantCache(CachePath).Lookup("D_MOTOR", "aa"));
    }

    [Fact]
    public void AStoreThatCannotWrite_ThrowsNothing()
    {
        // A regular file where the state directory should be.
        File.WriteAllText(Path.GetDirectoryName(CachePath)!, "");
        var c = new VariantCache(CachePath);
        c.Store("D_MOTOR", "aa", "N62_TUE2");
        Assert.Null(c.Lookup("D_MOTOR", "aa"));
    }

    [Fact]
    public void ALiveJobOnAGroup_WithAnUnwritableCache_StillRuns()
    {
        File.WriteAllText(Path.GetDirectoryName(CachePath)!, "");
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), new VariantCache(CachePath), null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("cmd_ident", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out _));
    }

    static string GrpHash() =>
        Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(Path.Combine(TestPaths.UpstreamTestEcu, "cmd_ident.grp")))).ToLowerInvariant();

    static int Wait(NativeEdiabasApi api)
    {
        var until = Environment.TickCount64 + 10_000;
        int s;
        while ((s = api.State()) == ApiState.Busy)
        {
            if (Environment.TickCount64 > until) throw new TimeoutException();
            Thread.Sleep(5);
        }
        return s;
    }

    [Fact]
    public void GroupDescribe_NoEntry_NeedsCar_NoCable()
    {
        var cables = new CableFactory(() => LiveCable.Replay(_rec.Empty()));
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, cables.Make, new VariantCache(CachePath), null, new MemoryLatch(), () => null) { Mode = RequestMode.Offline };
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.NeedsCar, api.ErrorCode());
        Assert.Equal(0, cables.Calls);
    }

    [Fact]
    public void GroupDescribe_WithEntry_UsesVariant()
    {
        var cache = new VariantCache(CachePath);
        // Deliberately not what the group really resolves to (cmd_test1), to show the cache decides.
        cache.Store("CMD_IDENT", GrpHash(), "cmd_test2");
        var cables = new CableFactory(() => LiveCable.Replay(_rec.Empty()));
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, cables.Make, cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Offline };
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out var n));
        var names = Enumerable.Range(1, n).Select(s => api.ResultText("JOBNAME", s, out var j) ? j : null).ToList();
        Assert.Contains("TEST_IFACE_FLAGS", names);
        Assert.Equal(0, cables.Calls);
    }

    [Theory]
    // A variant that exists only as a .grp (the group itself here) and one with no file at all.
    [InlineData("cmd_ident")]
    [InlineData("cmd_gone")]
    // Upstream opens cmd_test2.grp.prg, which is not there; the name is not cmd_test2.
    [InlineData("cmd_test2.grp")]
    public void GroupEntry_WhoseVariantHasNoPrg_FailsSys0000_AsUpstreamOpensIt(string variant)
    {
        // Upstream never resolves a group's variant again: after IDENTIFIKATION it opens
        // <variant>.prg (EdiabasNet.cs:5378), which fails with SYS-0000 when it is not there.
        var cache = new VariantCache(CachePath);
        cache.Store("CMD_IDENT", GrpHash(), variant);
        var cables = new CableFactory(() => LiveCable.Replay(_rec.Empty()));
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, cables.Make, cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Offline };
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal((int)EdiabasLib.EdiabasNet.ErrorCodes.EDIABAS_SYS_0000, api.ErrorCode());
        Assert.Equal("SYS-0000: INTERNAL ERROR", api.ErrorText());
        Assert.Equal(0, cables.Calls);
    }

    /// A copy of upstream's test Ecu folder, changed by `change`, so files can be added or removed.
    string EcuCopy(Action<string> change)
    {
        var ecu = Path.Combine(_dir, "ecu");
        Directory.CreateDirectory(ecu);
        foreach (var f in Directory.EnumerateFiles(TestPaths.UpstreamTestEcu))
        {
            File.Copy(f, Path.Combine(ecu, Path.GetFileName(f)));
        }

        change(ecu);
        return ecu;
    }

    [Fact]
    public void GroupLive_AnUnderscoreJob_WhoseFreshVariantIsOnlyAGrp_FailsSys0000_AndStoresIt()
    {
        // No cached variant in a live request: the group resolves at the car (cmd_test1), then
        // the offline job opens cmd_test1.prg as upstream does. Only cmd_test1.grp is there, a
        // group: its identification is not run again.
        var ecu = EcuCopy(d =>
        {
            File.Delete(Path.Combine(d, "cmd_test1.prg"));
            File.Copy(Path.Combine(d, "cmd_ident.grp"), Path.Combine(d, "cmd_test1.grp"));
        });
        var cache = new VariantCache(CachePath);
        var cables = new CableFactory(() => LiveCable.Replay(_rec.Empty()));
        using var api = new NativeEdiabasApi(ecu, cables.Make, cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal((int)EdiabasLib.EdiabasNet.ErrorCodes.EDIABAS_SYS_0000, api.ErrorCode());
        Assert.Equal("SYS-0000: INTERNAL ERROR", api.ErrorText());
        Assert.Equal(1, cables.Calls);
        Assert.Equal("cmd_test1", cache.Lookup("CMD_IDENT", GrpHash()));
    }

    [Theory]
    [InlineData("cmd_ident")]
    [InlineData("cmd_gone")]
    public void GroupEntry_WhoseVariantHasNoPrg_IsSys0000_WhateverAnEarlierJobLeft(string variant)
    {
        // An earlier offline job left SYS-0008 in the offline instance's ErrorCodeLast; the
        // variant's missing .prg is still answered SYS-0000.
        var cache = new VariantCache(CachePath);
        cache.Store("CMD_IDENT", GrpHash(), variant);
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Offline };
        Assert.True(api.Init());
        api.Job("cmd_test2", "_NOPE", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal((int)EdiabasLib.EdiabasNet.ErrorCodes.EDIABAS_SYS_0008, api.ErrorCode());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal((int)EdiabasLib.EdiabasNet.ErrorCodes.EDIABAS_SYS_0000, api.ErrorCode());
        Assert.Equal("SYS-0000: INTERNAL ERROR", api.ErrorText());
    }

    [Fact]
    public void GroupEntry_WhoseVariantIsBothAPrgAndAGrp_RunsThePrg()
    {
        var ecu = EcuCopy(d => File.Copy(Path.Combine(d, "cmd_ident.grp"), Path.Combine(d, "cmd_test2.grp")));
        var cache = new VariantCache(CachePath);
        cache.Store("CMD_IDENT", GrpHash(), "cmd_test2");
        using var api = new NativeEdiabasApi(ecu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Offline };
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out var n));
        var names = Enumerable.Range(1, n).Select(s => api.ResultText("JOBNAME", s, out var j) ? j : null).ToList();
        Assert.Contains("TEST_IFACE_FLAGS", names);
    }

    [Fact]
    public void GroupEntry_WithChangedHash_NeedsCar()
    {
        var cache = new VariantCache(CachePath);
        cache.Store("CMD_IDENT", "0000", "cmd_test2");
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null);
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.NeedsCar, api.ErrorCode());
    }

    [Fact]
    public void GroupLive_ResolvesAndStores()
    {
        var cache = new VariantCache(CachePath);
        var cables = new CableFactory(() => LiveCable.Replay(_rec.Empty()));
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, cables.Make, cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("cmd_ident", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Equal(1, cables.Calls);
        Assert.Equal("cmd_test1", cache.Lookup("CMD_IDENT", GrpHash()));
    }

    [Fact]
    public void LiveJobOnGroup_StoresVariant()
    {
        var cache = new VariantCache(CachePath);
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("cmd_ident", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Equal("cmd_test1", cache.Lookup("CMD_IDENT", GrpHash()));
    }

    // The cache says CMD_IDENT is cmd_test2, but the group resolves to cmd_test1 (the replay).
    VariantCache StaleCache()
    {
        var cache = new VariantCache(CachePath);
        cache.Store("CMD_IDENT", GrpHash(), "CMD_TEST2");
        return cache;
    }

    [Fact]
    public void LiveJob_AfterAScreenOnAStaleVariant_IsVariantChanged_AndDoesNotRun()
    {
        var cache = StaleCache();
        var cables = new CableFactory(() => LiveCable.Replay(_rec.Empty()));
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, cables.Make, cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());

        api.Job("CMD_IDENT", "_JOBCOMMENTS", "TEST_MATH", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.Equal(0, cables.Calls); // the screen ran offline, on the cached variant

        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.VariantChanged, api.ErrorCode());
        Assert.Equal(
            "CMD_IDENT is cmd_test1 on this car, but its job was checked against CMD_TEST2 (remembered from an earlier session). The job was not run. cmd_test1 is remembered now: run the same call once more.",
            api.ErrorText());
        // The group was resolved on the cable (its recording is empty: any job telegram would
        // have failed the replay), and the job gave no results.
        Assert.Equal(1, cables.Calls);
        Assert.Equal(KlineReason.Ok, cables.Last!.Reason);
        Assert.False(api.ResultSets(out _));
        Assert.Equal("cmd_test1", cache.Lookup("CMD_IDENT", GrpHash()));
    }

    [Fact]
    public void TheSameCallAgain_Runs()
    {
        var cache = StaleCache();
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("CMD_IDENT", "_JOBCOMMENTS", "TEST_MATH", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        api.End();

        Assert.True(api.Init());
        api.Job("CMD_IDENT", "_JOBCOMMENTS", "TEST_MATH", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out _));
        api.End();
    }

    [Fact]
    public void AfterAVariantChanged_AnotherLiveJobOnTheGroup_InTheSameRequest_Runs()
    {
        // As a batch: a screened job fails variant_changed, then an unscreened one on the same group.
        var cache = StaleCache();
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("CMD_IDENT", "_JOBCOMMENTS", "TEST_MATH", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Error, Wait(api));
        Assert.Equal(NativeErrorCodes.VariantChanged, api.ErrorCode());

        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out _));
        api.End();
    }

    [Fact]
    public void LiveJob_WithNoScreenInThisRequest_RunsAsBefore()
    {
        var cache = StaleCache();
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        Assert.True(api.ResultSets(out _));
        Assert.Equal("cmd_test1", cache.Lookup("CMD_IDENT", GrpHash()));
    }

    [Fact]
    public void AScreenInAnEarlierRequest_IsForgottenAtInit()
    {
        var cache = StaleCache();
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), cache, null, new MemoryLatch(), () => null) { Mode = RequestMode.Live };
        Assert.True(api.Init());
        api.Job("CMD_IDENT", "_JOBCOMMENTS", "TEST_MATH", "");
        Assert.Equal(ApiState.Ready, Wait(api));
        api.End();

        Assert.True(api.Init());
        api.Job("CMD_IDENT", "TEST_MATH", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
    }

    [Fact]
    public void PrgName_IsNotAGroup()
    {
        using var api = new NativeEdiabasApi(TestPaths.UpstreamTestEcu, () => LiveCable.Replay(_rec.Empty()), new VariantCache(CachePath), null, new MemoryLatch(), () => null);
        Assert.True(api.Init());
        api.Job("CMD_TEST2", "_JOBS", "", "");
        Assert.Equal(ApiState.Ready, Wait(api));
    }

    [Fact]
    [System.Runtime.Versioning.UnsupportedOSPlatform("windows")]
    public void TheCacheFile_IsMode0600()
    {
        if (OperatingSystem.IsWindows()) return;
        var dir = Path.Combine(Directory.CreateTempSubdirectory("ediabasd-vc-").FullName, "state");
        try
        {
            new VariantCache(Path.Combine(dir, "variants.json")).Store("G", "ab", "V");
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Path.Combine(dir, "variants.json")));
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(dir));
        }
        finally
        {
            Directory.Delete(Path.GetDirectoryName(dir)!, recursive: true);
        }
    }
}
