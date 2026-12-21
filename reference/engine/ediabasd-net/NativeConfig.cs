using System.Text.Json;
using EdiabasAgent.Core;

namespace Ediabasd;

/// Files and directories ediabasd keeps for its owner alone: mode 0600 and 0700 where the platform has modes.
public static class OwnerOnly
{
    /// Creates the directory with mode 0700 when it does not exist; one that does is left as it is.
    public static void CreateDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(path);
        }
        else
        {
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    /// FileStream options that create the file with mode 0600; an existing file keeps its mode.
    public static FileStreamOptions Options(FileMode mode)
    {
        var options = new FileStreamOptions { Mode = mode, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows())
        {
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }

        return options;
    }
}

/// A config a dev build's host factory refuses (<see cref="Cli.Run"/>: exit 78, the message on stderr).
public sealed class NativeConfigException(string message) : Exception(message);

/// <summary>
/// ediabasd's config: <c>$XDG_CONFIG_HOME/bimmer-bridge/config.json</c> (default
/// <c>~/.config/…</c>). State (audit log, variant cache, refusal latch) goes to the config's
/// <c>stateDir</c> (an absolute path, used as written), else <c>$XDG_STATE_HOME/bimmer-bridge/</c>
/// (default <c>~/.local/state/…</c>). An XDG value or a HOME that is not an absolute path is not
/// used; with neither, there is no config.
/// Unknown keys are errors: a typo must not leave a setting at its default silently.
/// </summary>
public sealed class NativeConfig
{
    public const string AppDir = "bimmer-bridge";

    public string EcuPath { get; set; } = "";

    /// The cable's device path; optional when exactly one FTDI cable is present.
    public string? Port { get; set; }

    public int JobTimeoutSeconds { get; set; } = 30;

    public int MaxJobTimeoutSeconds { get; set; } = 60;

    public List<string> ReviewedJobs { get; set; } = [];

    /// EdiabasLib's IFH/API traces of the live instance go here when set.
    public string? TraceDir { get; set; }

    /// libkline recordings of every live session go here when set.
    public string? RecordDir { get; set; }

    /// The FTDI latency timer set at open, 1 or 16 ms (M2's echo measurement; default 1).
    public int LatencyMs { get; set; } = 1;

    /// Where this config was read from (not a key).
    public string? ConfigPath { get; set; }

    /// The <c>stateDir</c> key as written (an absolute path, nothing appended); absent, null or
    /// blank: <c>$XDG_STATE_HOME/bimmer-bridge</c>, else <c>$HOME/.local/state/bimmer-bridge</c>.
    public string StateDir { get; set; } = "";

    /// Where <see cref="StateDir"/> came from: <c>"config"</c> (the <c>stateDir</c> key) or
    /// <c>"environment"</c> (not a key).
    public string StateDirFrom { get; set; } = "environment";

    public string AuditPath => Path.Combine(StateDir, "audit.log");

    /// The extra keys a dev build asked <see cref="Load"/> for that the file holds, as written
    /// (not validated: the dev build checks them). Empty for the installed engine, which asks for none.
    public IReadOnlyDictionary<string, JsonElement> Dev { get; private set; } = new Dictionary<string, JsonElement>(StringComparer.Ordinal);

    /// The extra keys <see cref="Load"/> was asked for, so a re-read of the same file accepts them too.
    internal IReadOnlyList<string> DevKeys { get; private set; } = [];

    public string VariantsPath => Path.Combine(StateDir, "variants.json");

    /// A frame-gate refusal, kept until the owner runs <c>ediabasd unlatch</c>.
    public string LatchPath => Path.Combine(StateDir, "latch.json");

    static readonly string[] Keys =
    [
        "ecuPath", "port", "jobTimeoutSeconds", "maxJobTimeoutSeconds", "reviewedJobs", "traceDir", "recordDir", "latencyMs", "stateDir",
    ];

    static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true,
    };

    sealed class Dto
    {
        public string? EcuPath { get; set; }
        public string? Port { get; set; }
        public int? JobTimeoutSeconds { get; set; }
        public int? MaxJobTimeoutSeconds { get; set; }
        public List<string>? ReviewedJobs { get; set; }
        public string? TraceDir { get; set; }
        public string? RecordDir { get; set; }
        public int? LatencyMs { get; set; }
        public string? StateDir { get; set; }
    }

    /// The default config path for this environment; null when neither XDG_CONFIG_HOME nor HOME
    /// is an absolute path.
    public static string? DefaultPath(IReadOnlyDictionary<string, string?> env) =>
        XdgDir(env, "XDG_CONFIG_HOME", ".config") is { } dir ? Path.Combine(dir, AppDir, "config.json") : null;

    /// An absolute XDG value, else an absolute HOME and the fallback, else null: a relative
    /// directory would move with the current directory, and the latch with it.
    static string? XdgDir(IReadOnlyDictionary<string, string?> env, string name, string fallback)
    {
        var v = env.TryGetValue(name, out var x) ? x : null;
        if (!string.IsNullOrEmpty(v) && Path.IsPathRooted(v))
        {
            return v;
        }

        var home = env.TryGetValue("HOME", out var h) ? h : null;
        return !string.IsNullOrEmpty(home) && Path.IsPathRooted(home) ? Path.Combine(home, fallback) : null;
    }

    /// The process environment, for <see cref="Load"/>.
    public static IReadOnlyDictionary<string, string?> ProcessEnv() => new Dictionary<string, string?>
    {
        ["HOME"] = Environment.GetEnvironmentVariable("HOME"),
        ["XDG_CONFIG_HOME"] = Environment.GetEnvironmentVariable("XDG_CONFIG_HOME"),
        ["XDG_STATE_HOME"] = Environment.GetEnvironmentVariable("XDG_STATE_HOME"),
    };

    /// Reads and validates the config. Never throws for I/O or bad input. devKeys names extra
    /// keys a dev build accepts (null, as the installed engine passes, accepts none: such a key is
    /// then an unknown key like any other); those present are returned in <see cref="Dev"/>
    /// unvalidated, and the error message's list of keys stays the installed engine's. A dev key
    /// that is one of the installed engine's keys is that key, never a dev key.
    public static (NativeConfig? Config, IReadOnlyList<string> Errors) Load(string? path, IReadOnlyDictionary<string, string?> env, IReadOnlyList<string>? devKeys = null)
    {
        devKeys ??= [];
        path ??= DefaultPath(env);
        if (path is null)
        {
            return (null, ["config: no config path: HOME is not set or not an absolute path, and XDG_CONFIG_HOME is not an absolute path"]);
        }

        string text;
        try
        {
            text = File.ReadAllText(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return (null, [$"config: cannot read {path} ({ex.GetType().Name}: {ex.Message}); create config.json with at least \"ecuPath\""]);
        }

        var errors = new List<string>();
        var dev = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        Dto? dto;
        try
        {
            using (var doc = JsonDocument.Parse(text, new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true }))
            {
                if (doc.RootElement.ValueKind != JsonValueKind.Object)
                {
                    return (null, ["config: the file must contain a JSON object"]);
                }

                var seen = new HashSet<string>(StringComparer.Ordinal);
                var reported = new HashSet<string>(StringComparer.Ordinal);
                foreach (var p in doc.RootElement.EnumerateObject())
                {
                    if (!seen.Add(p.Name) && reported.Add(p.Name))
                    {
                        errors.Add($"config: key \"{AuditLine.Neutralise(p.Name)}\" is given twice");
                    }

                    if (devKeys.Contains(p.Name, StringComparer.Ordinal) && !Keys.Contains(p.Name, StringComparer.Ordinal))
                    {
                        dev[p.Name] = p.Value.Clone();
                    }
                    else if (!Keys.Contains(p.Name, StringComparer.Ordinal))
                    {
                        errors.Add($"config: unknown key \"{AuditLine.Neutralise(p.Name)}\" (keys: {string.Join(", ", Keys)})");
                    }
                }
            }

            dto = JsonSerializer.Deserialize<Dto>(text, Options);
        }
        catch (JsonException ex)
        {
            return (null, [$"config: invalid JSON: {ex.Message}"]);
        }

        if (dto is null)
        {
            return (null, ["config: the file must contain a JSON object"]);
        }

        var c = new NativeConfig
        {
            EcuPath = dto.EcuPath ?? "",
            Port = string.IsNullOrWhiteSpace(dto.Port) ? null : dto.Port,
            JobTimeoutSeconds = dto.JobTimeoutSeconds ?? 30,
            MaxJobTimeoutSeconds = dto.MaxJobTimeoutSeconds ?? 60,
            ReviewedJobs = dto.ReviewedJobs ?? [],
            TraceDir = string.IsNullOrWhiteSpace(dto.TraceDir) ? null : dto.TraceDir,
            RecordDir = string.IsNullOrWhiteSpace(dto.RecordDir) ? null : dto.RecordDir,
            LatencyMs = dto.LatencyMs ?? 1,
            ConfigPath = path,
            Dev = dev,
            DevKeys = [.. devKeys],
        };
        if (!string.IsNullOrWhiteSpace(dto.StateDir))
        {
            c.StateDir = dto.StateDir;
            c.StateDirFrom = "config";
        }
        else if (XdgDir(env, "XDG_STATE_HOME", Path.Combine(".local", "state")) is { } state)
        {
            c.StateDir = Path.Combine(state, AppDir);
        }
        else
        {
            errors.Add("config: no state folder: HOME is not set or not an absolute path, and XDG_STATE_HOME is not an absolute path");
        }

        errors.AddRange(c.Validate());
        return errors.Count == 0 ? (c, errors) : (null, errors);
    }

    public IReadOnlyList<string> Validate()
    {
        var errors = new List<string>();
        if (string.IsNullOrWhiteSpace(EcuPath))
        {
            errors.Add("ecuPath: required (the folder holding your .prg and .grp files)");
        }
        else if (!Directory.Exists(EcuPath))
        {
            errors.Add($"ecuPath: {EcuPath} is not a folder");
        }

        if (StateDirFrom == "config" && !Path.IsPathRooted(StateDir))
        {
            errors.Add($"stateDir: must be an absolute path (got {StateDir})");
        }

        if (MaxJobTimeoutSeconds is < 1 or > AgentConfig.MaxJobTimeoutLimitSeconds)
        {
            errors.Add($"maxJobTimeoutSeconds: must be 1 to {AgentConfig.MaxJobTimeoutLimitSeconds} (got {MaxJobTimeoutSeconds})");
        }

        if (JobTimeoutSeconds < 1 || JobTimeoutSeconds > MaxJobTimeoutSeconds)
        {
            errors.Add($"jobTimeoutSeconds: must be 1 to maxJobTimeoutSeconds ({MaxJobTimeoutSeconds}) (got {JobTimeoutSeconds})");
        }

        if (LatencyMs is not (1 or 16))
        {
            errors.Add($"latencyMs: must be 1 or 16 (got {LatencyMs})");
        }

        for (var i = 0; i < ReviewedJobs.Count; i++)
        {
            if (string.IsNullOrWhiteSpace(ReviewedJobs[i]))
            {
                errors.Add($"reviewedJobs[{i}]: must not be blank");
            }
        }

        return errors;
    }
}
