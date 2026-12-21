using System.Diagnostics;

namespace EdiabasLib.Native.Tests;

/// A temp file held open by a child process (tail -f), so libkline's holder lookup can be
/// tested through P/Invoke without a USB device: libproc and /proc report any open file.
/// Dispose kills the child and deletes the file.
public sealed class HeldFile : IDisposable
{
    readonly Process _child;

    public HeldFile()
    {
        Path = System.IO.Path.GetTempFileName();
        _child = Process.Start(new ProcessStartInfo("tail", ["-f", Path])
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        }) ?? throw new InvalidOperationException("tail did not start");
    }

    public string Path { get; }

    public int Pid => _child.Id;

    /// The holders of the file once the child has opened it: polled, not slept for.
    public int[] WaitForHolders(TimeSpan timeout)
    {
        var until = DateTime.UtcNow + timeout;
        int[] pids;
        while ((pids = KlineLibrary.CableHolders(Path)).Length == 0 && DateTime.UtcNow < until)
        {
            Thread.Sleep(20);
        }
        return pids;
    }

    /// Kills the child and waits for it to exit.
    public void Exit()
    {
        if (!_child.HasExited)
        {
            _child.Kill();
        }
        _child.WaitForExit();
    }

    public void Dispose()
    {
        try
        {
            Exit();
        }
        finally
        {
            _child.Dispose();
            File.Delete(Path);
        }
    }
}
