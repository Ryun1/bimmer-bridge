namespace EdiabasAgent.Core;

/// <summary>What one watchdog check found.</summary>
/// <param name="ProbeDue">Time to check the listener answers.</param>
/// <param name="Note">Something to log that needs no action.</param>
public sealed record WatchdogCheck(bool ProbeDue, string? Note);

/// <summary>
/// The decisions of the agent's watchdog (issue #15), apart from the thread, the clock and the
/// socket, so they can be tested. The host calls <see cref="Tick"/> every few seconds from a
/// dedicated thread (never the thread pool, which may be what is starved) and reports each
/// listener probe to <see cref="ProbeResult"/>.
/// <list type="bullet">
/// <item>Listener stalled: the agent sends itself a request it cannot parse; Kestrel answers it
/// with 400 before the request pipeline (so there is no audit line). Several misses in a row mean
/// the agent no longer accepts connections, though its process is alive.</item>
/// <item>A long gap between two checks means the VM was paused or the Mac slept: the probe's
/// clock starts again and earlier misses do not count.</item>
/// </list>
/// </summary>
public sealed class WatchdogState
{
    public const int TickMs = 5_000;
    public const int ProbeEveryMs = 60_000;
    public const int ProbeMissesToExit = 3;

    /// <summary>A gap between ticks this long means the process was not running (VM paused).</summary>
    public const int PauseMs = 30_000;

    private long? _lastTickMs;
    private long _lastProbeMs;
    private int _probeMisses;

    /// <param name="startMs">Now, on the same clock as <see cref="Tick"/>.</param>
    public WatchdogState(long startMs)
    {
        _lastProbeMs = startMs;
    }

    public int ProbeMisses => _probeMisses;

    /// <param name="nowMs">Monotonic milliseconds.</param>
    /// <param name="listening">Whether the agent is listening now (false while it binds).</param>
    public WatchdogCheck Tick(long nowMs, bool listening)
    {
        string? note = null;
        if (_lastTickMs is { } last && nowMs - last >= PauseMs)
        {
            note = $"watchdog: {(nowMs - last) / 1000} s passed between two checks (VM paused or the Mac asleep?); its clocks start again";
            _lastProbeMs = nowMs;
            _probeMisses = 0;
        }

        _lastTickMs = nowMs;

        if (!listening)
        {
            // Binding or rebinding: nothing to probe, and misses from before do not count.
            _probeMisses = 0;
            _lastProbeMs = nowMs;
            return new WatchdogCheck(false, note);
        }

        var due = nowMs - _lastProbeMs >= ProbeEveryMs;
        if (due)
        {
            _lastProbeMs = nowMs;
        }

        return new WatchdogCheck(due, note);
    }

    /// <summary>Records one probe. Returns the exit reason once enough probes in a row missed.</summary>
    public string? ProbeResult(bool answered, string? why)
    {
        if (answered)
        {
            _probeMisses = 0;
            return null;
        }

        _probeMisses++;
        return _probeMisses >= ProbeMissesToExit
            ? $"the listener did not answer {_probeMisses} checks in a row, {ProbeEveryMs / 1000} s apart (last: {why ?? "no answer"})"
            : null;
    }
}
