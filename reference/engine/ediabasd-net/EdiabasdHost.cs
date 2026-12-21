using System.Diagnostics;
using EdiabasAgent.Core;
using EdiabasLib.Native;

namespace Ediabasd;

/// A process that has the cable's device open, as libkline found it; Name is "?" when it
/// cannot be read (the process may have exited).
public sealed record CableHolder(int Pid, string Name);

/// Builds EdiabasAgent.Core's EdiabasService over the native API, as the VM agent's
/// AgentContext does over api32.dll. No process conflict check: before a request opens the
/// cable, libkline is asked which of this user's other processes have it open, and its lock
/// file and exclusive open guard against the rest.
public sealed class EdiabasdHost : IDisposable
{
    readonly Func<string, IReadOnlyList<CableHolder>> _cableHolders;

    /// With no state directory (a config built in code) the latch is kept in memory, so it
    /// never lands in the working directory. gateIdentity (libkline's rule version and list
    /// hash) and cableHolders default to asking the loaded libkline. cableHealth, when set, is
    /// health's cable (a dev build's own source in place of a device), and then neither health
    /// nor the port's resolution asks libkline about a device; null, as the installed engine
    /// passes, keeps both asking libkline.
    public EdiabasdHost(
        NativeConfig config,
        Func<ILiveCable>? liveCable = null,
        IRefusalLatch? latch = null,
        Func<(uint Version, string List)>? gateIdentity = null,
        Func<string, IReadOnlyList<CableHolder>>? cableHolders = null,
        Func<CableHealth>? cableHealth = null)
    {
        Config = config;
        OwnCable = cableHealth;
        Latch = latch ?? (string.IsNullOrEmpty(config.StateDir) ? new MemoryLatch() : new RefusalLatch(config.LatchPath));
        _cableHolders = cableHolders ?? Holders;
        (GateIdentity, GateProblem) = CheckGate(gateIdentity ?? (() => (KlineLibrary.RuleVersion(), KlineLibrary.ListSha256_12())));
        Policy = JobPolicy.Embedded;
        Approvals = new ApprovalState(new ApprovalList(config.ReviewedJobs));
        Api = new NativeEdiabasApi(
            config.EcuPath,
            liveCable ?? (() => LiveCable.Device(ResolvePort() ?? "", config.RecordDir, config.LatencyMs)),
            new VariantCache(config.VariantsPath),
            config.TraceDir,
            Latch,
            CableBusy);
        Service = new EdiabasService(
            Api,
            new NoConflicts(),
            new EcuFolder(config.EcuPath),
            Policy,
            new CommentScreen(Policy.ScreenTerms, Policy.ScreenIgnore, Approvals),
            new SystemRunnerClock(),
            CableUse,
            Log,
            Dll,
            config.JobTimeoutSeconds,
            config.MaxJobTimeoutSeconds,
            AgentConfig.MinIdleReleaseSeconds);
    }

    public NativeConfig Config { get; }

    /// Health's cable when the host was given one (a dev build's own source); null for the
    /// installed engine, whose health asks libkline about the device.
    public Func<CableHealth>? OwnCable { get; }

    public JobPolicy Policy { get; }

    public ApprovalState Approvals { get; }

    /// Why the last re-read of the config failed (the file's path and what was wrong), while
    /// the previous list stays in force; null after a good re-read, and for a config built in
    /// code, which is never re-read. Shown in health.
    public string? ApprovalsProblem { get; private set; }

    /// Re-reads <c>reviewedJobs</c>, and nothing else, from the config file at the start of every
    /// request, so an approval the owner adds or removes applies without a restart. A file that
    /// is missing or invalid keeps the previous list, with one warning per distinct problem. A
    /// config built in code (no ConfigPath) is never re-read. Never throws; called on the
    /// request thread only.
    public void RefreshApprovals()
    {
        if (string.IsNullOrEmpty(Config.ConfigPath))
        {
            return;
        }

        try
        {
            var (loaded, errors) = NativeConfig.Load(Config.ConfigPath, NativeConfig.ProcessEnv(), Config.DevKeys);
            if (loaded is null)
            {
                KeepApprovals(string.Join("; ", errors));
                return;
            }

            ApprovalsProblem = null;
            var next = new ApprovalList(loaded.ReviewedJobs);
            if (next.SameAs(Approvals.Current))
            {
                return;
            }

            Approvals.Current = next;
            Log.Info($"reviewedJobs re-read: {next.PinnedCount} pinned, {next.IgnoredCount} ignored");
        }
        catch (Exception ex)
        {
            KeepApprovals($"{ex.GetType().Name}: {ex.Message}");
        }
    }

    /// Records a failed re-read; warns once per distinct problem.
    void KeepApprovals(string detail)
    {
        var problem = $"{Config.ConfigPath}: {detail}";
        if (problem != ApprovalsProblem)
        {
            ApprovalsProblem = problem;
            Log.Warn($"{Config.ConfigPath} cannot be re-read ({detail}); reviewedJobs keeps its previous list");
        }
    }

    public NativeEdiabasApi Api { get; }

    /// Set by a frame-gate refusal; every job is refused while it is.
    public IRefusalLatch Latch { get; }

    public EdiabasService Service { get; }

    /// The rule version and list hash libkline's frame gate reported when the host was built;
    /// both null when it could not be asked.
    public (uint? Version, string? List) GateIdentity { get; }

    /// Why libkline's frame gate is not this engine's own (its rule version or allow-list
    /// differs, or it could not be asked); null when they match. Every job is refused while
    /// it is set.
    public string? GateProblem { get; }

    public CableUse CableUse { get; } = new();

    public DllLoadState Dll { get; } = new();

    public StderrLog Log { get; } = new();

    /// A job did not stop after Break and its grace time: the process must exit.
    public bool Stuck => Dll.Stuck;

    /// The configured port, else the single FTDI cable present, else null (then opening the
    /// port fails with no_device; the reason is logged). A host given its own cable
    /// (<see cref="OwnCable"/>) never looks for an FTDI cable: without a configured port it has none.
    public string? ResolvePort()
    {
        if (!string.IsNullOrEmpty(Config.Port))
        {
            return Config.Port;
        }

        if (OwnCable != null)
        {
            return null;
        }

        var found = KlineLibrary.FindCable(out var count);
        if (found == null)
        {
            Log.Warn(count == 0
                ? "no FTDI K+DCAN cable found"
                : $"{count} FTDI cables found; set \"port\" in config.json to choose one");
        }

        return found;
    }

    /// This user's other processes that have the cable at port open; throws when the lookup
    /// fails, so a failure is never read as none.
    public IReadOnlyList<CableHolder> CableHolders(string port) => _cableHolders(port);

    /// Asked before a request opens the cable: a sentence naming the processes of this user
    /// that have it open, or null when there are none (or no single port to check; opening
    /// then fails with its own reason). A lookup that fails refuses the job too.
    public string? CableBusy()
    {
        try
        {
            var port = ResolvePort();
            if (port == null)
            {
                return null;
            }

            var holders = _cableHolders(port);
            if (holders.Count == 0)
            {
                return null;
            }

            var names = string.Join(", ", holders.Select(h => $"{h.Name} (pid {h.Pid})"));
            return holders.Count == 1
                ? $"{names} has the cable open; close it first."
                : $"{names} have the cable open; close them first.";
        }
        catch (Exception ex)
        {
            return $"Could not check which processes have the cable open ({ex.Message}); nothing was opened.";
        }
    }

    public void Dispose() => Api.Dispose();

    static ((uint?, string?) Identity, string? Problem) CheckGate(Func<(uint Version, string List)> ask)
    {
        uint version;
        string list;
        try
        {
            (version, list) = ask();
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException)
        {
            return ((null, null), $"libkline could not be asked for its rule version and list: {ex.Message}");
        }

        var rule = TelegramRule.Embedded;
        if (rule.Version is not { } ownVersion || rule.Sha256 is not { Length: >= 12 } ownSha)
        {
            return ((version, list), $"this engine's own telegram rule did not load: {rule.LoadError ?? "it has no hash"}");
        }

        var ownList = ownSha[..12];
        var differs = new List<string>();
        if (version != ownVersion)
        {
            differs.Add($"libkline enforces rule v{version} where this engine has rule v{ownVersion}");
        }

        if (!string.Equals(list, ownList, StringComparison.Ordinal))
        {
            differs.Add($"libkline's allow-list is list {list} where this engine's is list {ownList}");
        }

        return ((version, list), differs.Count == 0 ? null : string.Join("; ", differs));
    }

    static IReadOnlyList<CableHolder> Holders(string port) =>
        KlineLibrary.CableHolders(port).Select(pid => new CableHolder(pid, ProcessName(pid))).ToList();

    static string ProcessName(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            return string.IsNullOrEmpty(p.ProcessName) ? "?" : p.ProcessName;
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or NotSupportedException or System.ComponentModel.Win32Exception)
        {
            return "?";
        }
    }
}

public sealed class NoConflicts : IConflictCheck
{
    public IReadOnlyList<ConflictingProcess> Running() => [];
}

/// The service's log, on stderr (stdout carries the protocol).
public sealed class StderrLog : IEdiabasLog
{
    public void Info(string message) => Console.Error.WriteLine("ediabasd: " + message);

    public void Warn(string message) => Console.Error.WriteLine("ediabasd: warning: " + message);
}
