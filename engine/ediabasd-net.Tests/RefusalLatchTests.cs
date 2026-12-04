namespace Ediabasd.Tests;

public sealed class RefusalLatchTests : IDisposable
{
    readonly string _dir = Directory.CreateTempSubdirectory("ediabasd-latch-").FullName;

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    string LatchPath => Path.Combine(_dir, "state", "latch.json");

    internal static LatchInfo Info(string job = "FS_LESEN") =>
        new("2026-11-30T21:05:09Z", "NVE_65", job, "send", "service", "010F", "83 12 F1 14 FF FF 98", 7);

    [Fact]
    public void NoFile_IsNotLatched()
    {
        Assert.Null(new RefusalLatch(LatchPath).Current);
    }

    [Fact]
    public void Set_WritesTheFile_AndANewInstanceReadsIt()
    {
        new RefusalLatch(LatchPath).Set(Info());
        Assert.True(File.Exists(LatchPath));
        Assert.Equal(Info(), new RefusalLatch(LatchPath).Current);
        Assert.Contains("\"frameLength\"", File.ReadAllText(LatchPath));
        // Only the latch itself is left: the temp file was renamed.
        Assert.Equal(["latch.json"], Directory.GetFiles(Path.GetDirectoryName(LatchPath)!).Select(Path.GetFileName));
    }

    [Fact]
    public void Set_Twice_KeepsTheFirst()
    {
        var latch = new RefusalLatch(LatchPath);
        latch.Set(Info("FS_LESEN"));
        latch.Set(Info("ENDE"));
        Assert.Equal("FS_LESEN", latch.Current!.Job);
        new RefusalLatch(LatchPath).Set(Info("IDENT"));
        Assert.Equal("FS_LESEN", new RefusalLatch(LatchPath).Current!.Job);
    }

    [Fact]
    public void Clear_RemovesTheFile_AndSaysWhetherThereWasOne()
    {
        var latch = new RefusalLatch(LatchPath);
        latch.Set(Info());
        Assert.True(latch.Clear());
        Assert.False(File.Exists(LatchPath));
        Assert.Null(latch.Current);
        Assert.False(latch.Clear());
    }

    [Fact]
    public void AnUnreadableFile_IsALatch()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LatchPath)!);
        File.WriteAllText(LatchPath, "{");
        var latch = new RefusalLatch(LatchPath);
        var current = latch.Current;
        Assert.NotNull(current);
        Assert.Equal("latch_file_unreadable", current.Reason);
        Assert.Equal(new LatchInfo("", null, null, "latch", "latch_file_unreadable", null, "", 0), current);

        // A Set does not overwrite it, and Clear counts it as a latch.
        latch.Set(Info());
        Assert.Equal("latch_file_unreadable", latch.Current!.Reason);
        Assert.True(latch.Clear());
        Assert.Null(latch.Current);
    }

    [Fact]
    public void AFileMissingItsFields_IsALatch()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LatchPath)!);
        File.WriteAllText(LatchPath, "{}");
        Assert.Equal("latch_file_unreadable", new RefusalLatch(LatchPath).Current!.Reason);
    }

    [Fact]
    public void TheFile_IsMode0600()
    {
        if (OperatingSystem.IsWindows()) return; // ediabasd runs on macOS and Linux
        new RefusalLatch(LatchPath).Set(Info());
        Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(LatchPath));
    }

    [Fact]
    public void AFailedWrite_KeepsThisProcessLatched_AndThrowsNothing()
    {
        // A regular file where the state directory should be: the latch cannot be written.
        var blocker = Path.Combine(_dir, "state");
        File.WriteAllText(blocker, "");
        var latch = new RefusalLatch(LatchPath);
        latch.Set(Info("FS_LESEN"));
        Assert.Equal(Info("FS_LESEN"), latch.Current);
        latch.Set(Info("ENDE"));
        Assert.Equal("FS_LESEN", latch.Current!.Job);
        Assert.True(latch.Clear());
        Assert.Null(latch.Current);
    }

    [Fact]
    public void AFileThatCannotBeReached_IsALatch()
    {
        if (OperatingSystem.IsWindows() || Environment.UserName == "root") return; // root searches any directory
        var latch = new RefusalLatch(LatchPath);
        latch.Set(Info());
        var stateDir = Path.GetDirectoryName(LatchPath)!;
        var mode = File.GetUnixFileMode(stateDir);
        File.SetUnixFileMode(stateDir, UnixFileMode.None);
        try
        {
            Assert.Equal("latch_file_unreadable", new RefusalLatch(LatchPath).Current?.Reason);
        }
        finally
        {
            File.SetUnixFileMode(stateDir, mode);
        }
    }

    [Fact]
    public void ARefusalMetWhileTheDirectoryCannotBeReached_IsKept()
    {
        if (OperatingSystem.IsWindows() || Environment.UserName == "root") return; // root searches any directory
        var stateDir = Path.GetDirectoryName(LatchPath)!;
        Directory.CreateDirectory(stateDir);
        var mode = File.GetUnixFileMode(stateDir);
        var latch = new RefusalLatch(LatchPath);
        File.SetUnixFileMode(stateDir, UnixFileMode.None);
        try
        {
            latch.Set(Info("FS_LESEN"));
        }
        finally
        {
            File.SetUnixFileMode(stateDir, mode);
        }

        // Reachable again, with no file: this process is still latched, with the refusal it met.
        Assert.False(File.Exists(LatchPath));
        Assert.Equal(Info("FS_LESEN"), latch.Current);
        latch.Set(Info("ENDE"));
        Assert.Equal("FS_LESEN", latch.Current!.Job);
    }

    [Fact]
    public void ASetOverAnUnreadableFile_LeavesTheFile_AndKeepsTheRefusal()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(LatchPath)!);
        File.WriteAllText(LatchPath, "{");
        var latch = new RefusalLatch(LatchPath);
        latch.Set(Info());
        Assert.Equal("{", File.ReadAllText(LatchPath));
        File.Delete(LatchPath);
        Assert.Equal(Info(), latch.Current);
    }

    [Fact]
    public void MemoryLatch_KeepsTheFirst_AndClears()
    {
        var latch = new MemoryLatch();
        Assert.Null(latch.Current);
        latch.Set(Info("FS_LESEN"));
        latch.Set(Info("ENDE"));
        Assert.Equal("FS_LESEN", latch.Current!.Job);
        Assert.True(latch.Clear());
        Assert.Null(latch.Current);
        Assert.False(latch.Clear());
    }

    [Fact]
    public void TheLatchedMessage_SaysWhenWhatAndHowToClearIt()
    {
        var f = Info().Failure();
        Assert.Equal("frame_refused", f.Error.Code);
        Assert.Equal(403, f.Status);
        Assert.Equal(
            "The bridge stopped using the cable at 2026-11-30T21:05:09Z: the frame gate refused a send (service) during NVE_65 FS_LESEN. " +
            "Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.",
            f.Error.Message);
        Assert.Equal(new EdiabasAgent.Core.FrameRefusalDetails("send", "service", "010F", "83 12 F1 14 FF FF 98", Latched: true), f.Error.Details);
    }

    [Fact]
    public void TheLatchedMessage_LeavesOutWhatIsNotKnown()
    {
        var f = LatchInfo.Unreadable.Failure();
        Assert.DoesNotContain("null", f.Error.Message);
        Assert.DoesNotContain(" at :", f.Error.Message);
        Assert.Contains("refused a latch (latch_file_unreadable). Every job", f.Error.Message);
    }

    [Fact]
    public void From_ACableRefusal_TakesItsDetails_AndAMissingOneIsAnUnknownSend()
    {
        var info = LatchInfo.From(new EdiabasLib.Native.KlineRefusal("concept", "ds2", 0x0006u, "", 0), "CMD_TEST1", "TEST_MATH");
        Assert.Equal(("concept", "ds2", "0006", "", 0), (info.What, info.Reason, info.Concept, info.Frame, info.FrameLength));
        Assert.Matches(@"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$", info.At);

        var unknown = LatchInfo.From(null, "CMD_TEST1", "TEST_MATH");
        Assert.Equal(("send", "unknown", null), (unknown.What, unknown.Reason, unknown.Concept));
    }
}
