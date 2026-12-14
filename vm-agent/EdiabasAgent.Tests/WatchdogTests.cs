using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>Issue #15: when the agent's watchdog ends the process, and when it must not.</summary>
public class WatchdogTests
{
    /// <summary>Ticks every <see cref="WatchdogState.TickMs"/> from <paramref name="from"/> to <paramref name="to"/>.</summary>
    private static List<WatchdogCheck> Run(WatchdogState s, long from, long to, bool listening = true)
    {
        var checks = new List<WatchdogCheck>();
        for (var t = from; t <= to; t += WatchdogState.TickMs)
        {
            checks.Add(s.Tick(t, listening));
        }

        return checks;
    }

    [Fact]
    public void PauseBetweenTicks_RestartsTheClocks()
    {
        // Two probes missed, then the VM paused for five hours.
        var s = new WatchdogState(0);
        Run(s, 5_000, 55_000);
        s.ProbeResult(false, "x");
        s.ProbeResult(false, "x");
        var wake = s.Tick(55_000 + 5 * 3600_000, true);

        Assert.False(wake.ProbeDue);
        Assert.Contains("passed between two checks", wake.Note);
        Assert.Equal(0, s.ProbeMisses);

        // The next probe is a minute after the wake-up.
        var after = Run(s, 55_000 + 5 * 3600_000 + 5_000, 55_000 + 5 * 3600_000 + WatchdogState.ProbeEveryMs);
        Assert.Equal(1, after.Count(c => c.ProbeDue));
        Assert.True(after[^1].ProbeDue);
    }

    [Fact]
    public void Probe_IsDueEveryMinute_OnlyWhileListening()
    {
        var s = new WatchdogState(0);
        var due = Run(s, 5_000, 180_000).Count(c => c.ProbeDue);
        Assert.Equal(3, due);

        var notListening = new WatchdogState(0);
        Assert.DoesNotContain(Run(notListening, 5_000, 180_000, listening: false), c => c.ProbeDue);
    }

    [Fact]
    public void ThreeMissedProbesInARow_Exit_AnAnswerResets()
    {
        var s = new WatchdogState(0);
        Assert.Null(s.ProbeResult(false, "no answer within 10 s"));
        Assert.Null(s.ProbeResult(false, "no answer within 10 s"));
        Assert.Null(s.ProbeResult(true, null));
        Assert.Null(s.ProbeResult(false, "x"));
        Assert.Null(s.ProbeResult(false, "x"));
        var exit = s.ProbeResult(false, "socket error ConnectionRefused");

        Assert.NotNull(exit);
        Assert.Contains("3 checks in a row", exit);
        Assert.Contains("ConnectionRefused", exit);
    }

    [Fact]
    public void Rebinding_ForgetsEarlierMisses()
    {
        var s = new WatchdogState(0);
        s.ProbeResult(false, "x");
        s.ProbeResult(false, "x");
        s.Tick(5_000, listening: false);

        Assert.Equal(0, s.ProbeMisses);
        Assert.Null(s.ProbeResult(false, "x"));
    }
}
