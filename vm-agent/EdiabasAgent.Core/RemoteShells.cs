namespace EdiabasAgent.Core;

/// <summary>
/// Remote shells /health reports when they run in the VM (<c>remoteShells</c>). A shell into the
/// VM goes around every layer of the bridge: it can edit config.json, XGate.ini or EDIABAS.INI, or
/// load api32.dll itself. The agent only says so; it never stops, starts or changes a service.
/// </summary>
public static class RemoteShells
{
    /// <summary>Process names of remote shells, without <c>.exe</c>: OpenSSH's service and, from
    /// OpenSSH 9.8, its per-session process (which can outlive <c>Stop-Service sshd</c>).</summary>
    public static readonly IReadOnlyList<string> ProcessNames = ["sshd", "sshd-session"];

    /// <summary>The <see cref="ProcessNames"/> among <paramref name="runningProcessNames"/>:
    /// compared ignoring case and one trailing <c>.exe</c>, each named once, in
    /// <see cref="ProcessNames"/> order.</summary>
    public static IReadOnlyList<string> Among(IEnumerable<string> runningProcessNames)
    {
        var running = new HashSet<string>(
            runningProcessNames.Where(n => !string.IsNullOrEmpty(n)).Select(ConflictMatcher.Normalize),
            StringComparer.OrdinalIgnoreCase);
        return ProcessNames.Where(running.Contains).ToList();
    }
}
