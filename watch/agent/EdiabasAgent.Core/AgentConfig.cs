using System.Text.Json;
using System.Text.Json.Serialization;

namespace EdiabasAgent.Core;

/// <summary>Result of loading a config file: either a validated config or every error found.</summary>
public sealed class ConfigLoadResult
{
    private ConfigLoadResult(AgentConfig? config, IReadOnlyList<string> errors)
    {
        Config = config;
        Errors = errors;
    }

    public AgentConfig? Config { get; }
    public IReadOnlyList<string> Errors { get; }

    /// <summary>Problems that do not stop the agent (an unknown key, a log root that grants
    /// nothing). Empty when the load failed.</summary>
    public IReadOnlyList<string> Warnings => Config?.Warnings ?? [];

    public bool Ok => Config is not null && Errors.Count == 0;

    internal static ConfigLoadResult Success(AgentConfig config) => new(config, []);
    internal static ConfigLoadResult Failure(IReadOnlyList<string> errors) => new(null, errors);
}

/// <summary>
/// The agent's configuration (<c>C:\ProgramData\EdiabasBridge\config.json</c>).
/// Missing properties take the defaults below; unknown top-level properties are ignored with a
/// warning; comments and trailing commas are tolerated.
/// </summary>
public sealed class AgentConfig
{
    public const string DefaultConfigPath = @"C:\ProgramData\EdiabasBridge\config.json";
    public const string DefaultLogDirectory = @"C:\ProgramData\EdiabasBridge\logs";
    public const string AutoBind = "auto";

    public string BindAddress { get; set; } = AutoBind;
    public int Port { get; set; } = 8765;
    public string TokenFile { get; set; } = @"C:\ProgramData\EdiabasBridge\token.txt";
    /// <summary>Only to report a process that has this DLL loaded as a BMW tool (/health's
    /// <c>conflictingProcesses</c>); the agent never loads it.</summary>
    public string EdiabasDll { get; set; } = @"C:\EDIABAS\BIN\api32.dll";
    public string LogDirectory { get; set; } = DefaultLogDirectory;
    public List<string> LogRoots { get; set; } = [@"C:\EDIABAS\TRACE", @"C:\NCSEXPER\WORK"];
    public List<string> ConflictProcesses { get; set; } = ["INPALOAD", "TOOL32", "NCSEXPER", "WINKFPT", "BMW Coding Tool", "WINKFP", "ISTAGUI"];

    /// <summary>The keys of the EDIABAS path the agent had until 0.15.0. An installed config.json
    /// still holds them (Update keeps the file as it is), so each is a warning, never an error,
    /// whatever its value.</summary>
    public static readonly IReadOnlyList<string> RemovedEdiabasKeys =
    [
        "ecuPath", "reviewedJobs", "jobTimeoutSeconds", "maxJobTimeoutSeconds", "ediabasIdleReleaseSeconds",
        "telegramCheck", "ediabasInterface", "requireGate",
    ];

    /// <summary>Set by <see cref="Parse"/>; logged when the agent starts.</summary>
    [JsonIgnore]
    public IReadOnlyList<string> Warnings { get; private set; } = [];

    [JsonIgnore]
    public bool IsAutoBind => string.Equals(BindAddress, AutoBind, StringComparison.OrdinalIgnoreCase);

    private static readonly JsonSerializerOptions ReadOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Skip,
    };

    /// <summary>Reads and validates a config file. Never throws for I/O or parse problems.</summary>
    public static ConfigLoadResult Load(string path)
    {
        string text;
        try
        {
            text = File.ReadAllText(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return ConfigLoadResult.Failure([$"config: cannot read '{path}': {ex.GetType().Name}: {ex.Message}"]);
        }

        return Parse(text);
    }

    /// <summary>Parses and validates config JSON. Never throws for bad input.</summary>
    public static ConfigLoadResult Parse(string json)
    {
        if (json.Length > 0 && json[0] == '\uFEFF')
        {
            json = json[1..];
        }

        AgentConfig? config;
        try
        {
            config = JsonSerializer.Deserialize<AgentConfig>(json, ReadOptions);
        }
        catch (JsonException ex)
        {
            return ConfigLoadResult.Failure([$"config: invalid JSON: {ex.Message}"]);
        }

        if (config is null)
        {
            return ConfigLoadResult.Failure(["config: the file must contain a JSON object"]);
        }

        var duplicates = DuplicateKeys(json);
        if (duplicates.Count > 0)
        {
            return ConfigLoadResult.Failure(duplicates);
        }

        var errors = config.Validate();
        if (errors.Count > 0)
        {
            return ConfigLoadResult.Failure(errors);
        }

        config.Warnings = [.. UnknownKeys(json), .. config.LogRootWarnings()];
        return ConfigLoadResult.Success(config);
    }

    private static readonly HashSet<string> KnownKeys = new(
        typeof(AgentConfig).GetProperties()
            .Where(p => p.CanWrite && p.SetMethod!.IsPublic && !Attribute.IsDefined(p, typeof(JsonIgnoreAttribute)))
            .Select(p => JsonNamingPolicy.CamelCase.ConvertName(p.Name)),
        StringComparer.OrdinalIgnoreCase);

    /// <summary>Read by the agent before 0.5.0; the Mac's config.local.json has it now.</summary>
    private const string RemovedVoltageSourcesKey = "voltageSources";

    /// <summary>Written by install.ps1 and update.ps1 (the default conflict processes this file
    /// has been offered); the agent does not read it, and it is not a typo.</summary>
    private const string SetupConflictDefaultsOfferedKey = "conflictDefaultsOffered";

    /// <summary>Top-level keys the agent does not read. A typo ("logRoot") would otherwise be
    /// silent and the setting would keep its default. A key the agent read before (the EDIABAS
    /// path's, <c>voltageSources</c>) gets its own wording.</summary>
    private static List<string> UnknownKeys(string json)
    {
        var warnings = new List<string>();
        try
        {
            using var doc = JsonDocument.Parse(json, new JsonDocumentOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true,
            });
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return warnings;
            }

            foreach (var p in doc.RootElement.EnumerateObject())
            {
                if (RemovedEdiabasKeys.FirstOrDefault(k => string.Equals(k, p.Name, StringComparison.OrdinalIgnoreCase)) is { } removed)
                {
                    warnings.Add($"config: {removed} is no longer used: this agent has no EDIABAS path. Remove the key.");
                }
                else if (string.Equals(p.Name, RemovedVoltageSourcesKey, StringComparison.OrdinalIgnoreCase))
                {
                    // The Mac builds the vehicle-status batch now (config.local.json), whatever the value here.
                    warnings.Add("voltageSources is no longer used; set it on the Mac");
                }
                else if (!KnownKeys.Contains(p.Name)
                         && !string.Equals(p.Name, SetupConflictDefaultsOfferedKey, StringComparison.OrdinalIgnoreCase))
                {
                    warnings.Add($"config: unknown key \"{Printable(p.Name)}\" is ignored (a typo?)");
                }
            }
        }
        catch (JsonException)
        {
            // The serializer accepted it; nothing more to say.
        }

        return warnings;
    }

    /// <summary>Top-level keys given more than once, in any case. The serializer would keep the
    /// last one silently; "port": 8765 followed by "PORT": 8766 must not change the port without
    /// a word, so each repeat is an error, even with the same value.</summary>
    private static List<string> DuplicateKeys(string json)
    {
        var errors = new List<string>();
        try
        {
            using var doc = JsonDocument.Parse(json, new JsonDocumentOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true,
            });
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return errors;
            }

            var first = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var p in doc.RootElement.EnumerateObject())
            {
                if (first.TryGetValue(p.Name, out var earlier))
                {
                    errors.Add($"config: key \"{Printable(p.Name)}\" appears more than once (also as \"{Printable(earlier)}\"); the agent does not guess which one is meant");
                }
                else
                {
                    first[p.Name] = p.Name;
                }
            }
        }
        catch (JsonException ex)
        {
            // The serializer accepted it; a document this reader refuses is not trusted either.
            errors.Add($"config: invalid JSON: {ex.Message}");
        }

        return errors;
    }

    /// <summary>A log root the path rules refuse grants nothing and is shown missing; say so at start.</summary>
    private List<string> LogRootWarnings()
    {
        var warnings = new List<string>();
        for (var i = 0; i < LogRoots.Count; i++)
        {
            if (PathRules.Check(PathRules.TrimRoot(LogRoots[i])) is { } reason)
            {
                warnings.Add($"logRoots[{i}]: \"{Printable(LogRoots[i])}\" is not used ({reason}); write a full path such as C:\\EDIABAS\\TRACE");
            }
        }

        return warnings;
    }

    /// <summary>Returns every validation error; empty when the config is valid.</summary>
    public IReadOnlyList<string> Validate()
    {
        var errors = new List<string>();

        if (Port is < 1 or > 65535)
        {
            errors.Add($"port: must be between 1 and 65535 (got {Port})");
        }

        // Safety rule: bind to one literal IPv4 address or "auto". Never a wildcard, never a hostname.
        if (BindAddress is null)
        {
            errors.Add("bindAddress: must be \"auto\" or one literal IPv4 address (got null)");
        }
        else if (!IsAutoBind && !BindAddressSelector.TryParseLiteral(BindAddress, out _))
        {
            errors.Add($"bindAddress: must be \"auto\" or one literal unicast IPv4 address such as 192.168.64.3; " +
                       $"wildcards (0.0.0.0, *, +, ::), hostnames and IPv6 are not allowed (got \"{Printable(BindAddress)}\")");
        }

        RequireNonEmpty(errors, "tokenFile", TokenFile);
        RequireNonEmpty(errors, "ediabasDll", EdiabasDll);
        RequireNonEmpty(errors, "logDirectory", LogDirectory);

        RequireList(errors, "logRoots", LogRoots, allowBlankEntries: false);
        RequireList(errors, "conflictProcesses", ConflictProcesses, allowBlankEntries: false);

        return errors;
    }

    private static void RequireNonEmpty(List<string> errors, string name, string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            errors.Add($"{name}: must not be empty");
        }
    }

    private static void RequireList(List<string> errors, string name, List<string>? list, bool allowBlankEntries)
    {
        if (list is null)
        {
            errors.Add($"{name}: must be an array (got null)");
            return;
        }

        if (!allowBlankEntries && list.Any(string.IsNullOrWhiteSpace))
        {
            errors.Add($"{name}: entries must not be empty");
        }
    }

    private static string Printable(string s)
    {
        var chars = s.Select(c => char.IsControl(c) ? '?' : c).Take(64).ToArray();
        return new string(chars);
    }
}
