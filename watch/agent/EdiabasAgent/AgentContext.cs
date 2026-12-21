using System.Net;
using System.Reflection;
using EdiabasAgent.Audit;
using EdiabasAgent.Core;
using EdiabasAgent.Logging;
using EdiabasAgent.Logs;
using EdiabasAgent.Proc;

namespace EdiabasAgent;

/// <summary>Process-wide state shared by the host, the pipeline and the handlers.</summary>
internal sealed class AgentContext
{
    /// <summary>The endpoint groups this build has (docs/api.md /health <c>capabilities</c>).</summary>
    public static readonly IReadOnlyList<string> Capabilities = ["capture", "logs"];

    public AgentContext(AgentConfig config, TokenAuth auth, AgentLog log, AuditLog audit, bool elevated, int sessionId)
    {
        Config = config;
        Auth = auth;
        Log = log;
        Audit = audit;
        Elevated = elevated;
        SessionId = sessionId;
        Conflicts = new ConflictCheck(config.ConflictProcesses, config.EdiabasDll);
        Logs = new LogService(config.LogRoots, new LogAccess());
    }

    public static string Version { get; } =
        typeof(AgentContext).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
        ?? typeof(AgentContext).Assembly.GetName().Version?.ToString(3)
        ?? "0.0.0";

    public DateTimeOffset StartedAt { get; } = DateTimeOffset.UtcNow;

    public AgentConfig Config { get; }
    public TokenAuth Auth { get; }
    public AgentLog Log { get; }
    public AuditLog Audit { get; }
    public ConflictCheck Conflicts { get; }
    public bool Elevated { get; }
    public int SessionId { get; }

    /// <summary>Read-only access to the files under the config's <c>logRoots</c>.</summary>
    public LogService Logs { get; }

    /// <summary>The address and port the agent listens on now; null while it binds or rebinds.
    /// The watchdog probes it.</summary>
    public IPEndPoint? Listening
    {
        get => Volatile.Read(ref _listening);
        set => Volatile.Write(ref _listening, value);
    }

    private IPEndPoint? _listening;
}
