using System.ComponentModel;
using System.Diagnostics;

namespace EdiabasAgent.Proc;

/// <summary>The running processes, as the conflict check and /health's <c>remoteShells</c> read them.</summary>
internal static class RunningProcesses
{
    /// <summary>The process's name without <c>.exe</c>; false if it has exited or cannot be queried.</summary>
    public static bool TryGetName(Process p, out string name)
    {
        try
        {
            name = p.ProcessName;
            return true;
        }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception or NotSupportedException)
        {
            name = "";
            return false;
        }
    }

    /// <summary>The names of every running process that can be queried. Each
    /// <see cref="Process"/> is disposed here: /health calls this on every answer.</summary>
    public static List<string> Names()
    {
        var names = new List<string>();
        foreach (var p in Process.GetProcesses())
        {
            using (p)
            {
                if (TryGetName(p, out var name))
                {
                    names.Add(name);
                }
            }
        }

        return names;
    }
}
