using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace EdiabasAgent.Core;

// Response records for docs/api.md. Property order here is the JSON property order.

/// <summary><c>details</c> is null when there are none; otherwise one of the records in EdiabasModels.cs.</summary>
public sealed record ErrorDetail(string Code, string Message, object? Details);

public sealed record ErrorBody(ErrorDetail Error);

public sealed record OsInfo(string Description, string OsArchitecture, string ProcessArchitecture);

public sealed record ConflictingProcess(string Name, int Pid);

/// <summary><c>Loaded</c>: whether the agent has api32.dll loaded right now (docs/api.md, "Idle release").
/// <c>Stuck</c>: a job did not stop after <c>apiBreak</c>; EDIABAS is not used again until the agent restarts.
/// <c>HeldOpen</c>: <c>apiEnd</c> threw, so EDIABAS stays loaded and the interface in use until the agent restarts.
/// <c>Interface</c>: the configured <c>ediabasInterface</c> opened with <c>apiInitExt</c> (such as <c>GATE:OBD</c>); null when
/// <c>apiInit</c> opens EDIABAS.INI's interface. <c>RequireGate</c>: EDIABAS requests are refused unless <c>Interface</c> is a <c>GATE:</c> one,
/// <c>XGate.ini</c> is at enforce and the loaded gate reports enforce with the agent's telegram list. <c>Gate</c>: null unless <c>Interface</c> is a <c>GATE:</c> one.</summary>
public sealed record EdiabasInfo(string DllPath, bool DllFound, bool Loaded, bool Stuck, bool HeldOpen, string? Interface = null, bool RequireGate = false, GateInfo? Gate = null);

/// <summary>The telegram gate: <c>IniMode</c>, the mode <c>XGate.ini</c> beside api32.dll sets now (<c>log</c> or <c>enforce</c>);
/// <c>LoadedMode</c>, <c>LoadedRule</c>, <c>LoadedList</c>: what the loaded XGate32.dll reported in the last <c>CHECK</c> line the
/// telegram check read (its mode, telegram list version and the first 12 hex digits of the list's SHA-256), all null until a
/// request went through the gate; when that DLL does not report them, <c>LoadedMode</c> is <see cref="Unreported"/> and the
/// other two null.</summary>
public sealed record GateInfo(string IniMode, string? LoadedMode, int? LoadedRule, string? LoadedList)
{
    /// <summary><c>LoadedMode</c> when the last <c>CHECK</c> line did not report a mode (a DLL from before 0.10.0).</summary>
    public const string Unreported = "unreported";

    /// <summary>/health's <c>gate</c> from <c>XGate.ini</c>'s mode and the last <c>CHECK</c> line read (null: no request
    /// went through the gate since the agent started).</summary>
    public static GateInfo From(string iniMode, GateLog.Check? last) =>
        last is null ? new(iniMode, null, null, null) : new(iniMode, last.Mode ?? Unreported, last.Rule, last.List);
}

/// <summary>The telegram check: its <c>mode</c> (<c>enforce</c>, <c>report</c> or <c>off</c>) and its latch
/// (null until a finding under enforce; then every EDIABAS request is refused until the agent restarts).</summary>
public sealed record TelegramCheckInfo(string Mode, TelegramLatchInfo? Latch);

/// <summary>How many distinct <c>reviewedJobs</c> entries are pinned to a description, and how many are ignored (unpinned or malformed: they approve nothing).</summary>
public sealed record ApprovalCounts(int Pinned, int Ignored, IReadOnlyList<string> Entries, string Hash);

public sealed record HealthResponse(
    string Agent,
    string Version,
    string StartedAt,
    long UptimeSeconds,
    OsInfo Os,
    string User,
    bool Elevated,
    int SessionId,
    string BindAddress,
    int Port,
    string? Gateway,
    IReadOnlyList<ConflictingProcess> ConflictingProcesses,
    EdiabasInfo Ediabas,
    string? LastCableUseAt,
    int? PolicyVersion,
    string? PolicySha256,
    IReadOnlyList<string> Capabilities,
    ApprovalCounts Approvals,
    int? TelegramsVersion = null,
    string? TelegramsSha256 = null,
    TelegramCheckInfo? TelegramCheck = null,
    IReadOnlyList<string>? RemoteShells = null)
{
    public const string AgentName = "ediabas-bridge-agent";
}

/// <summary><c>GET /hello</c>: the agent's name and its proof of holding the token (decision D5).</summary>
public sealed record HelloResponse(string Agent, string Proof);

public sealed record Bounds(int X, int Y, int Width, int Height);

public sealed record WindowInfo(string Handle, string Title, string? ProcessName, int Pid, Bounds Bounds, bool Minimized);

public sealed record WindowsResponse(IReadOnlyList<WindowInfo> Windows);

/// <summary>Error codes from docs/api.md and their HTTP status.</summary>
public static class ApiErrors
{
    public const string Unauthorized = "unauthorized";
    public const string Forbidden = "forbidden";
    public const string NotFound = "not_found";
    public const string MethodNotAllowed = "method_not_allowed";
    public const string InternalError = "internal_error";

    public const string BadRequest = "bad_request";
    public const string JobNotAllowed = "job_not_allowed";
    public const string JobNeedsReview = "job_needs_review";
    public const string EcuNotFound = "ecu_not_found";
    public const string JobNotFound = "job_not_found";
    public const string TableNotFound = "table_not_found";
    public const string SgbdUnreadable = "sgbd_unreadable";
    public const string CableInUse = "cable_in_use";
    public const string EdiabasError = "ediabas_error";
    public const string CableNotFound = "cable_not_found";
    public const string EdiabasUnavailable = "ediabas_unavailable";
    public const string JobTimeout = "job_timeout";
    public const string NotRun = "not_run";
    public const string TelegramNotAllowed = "telegram_not_allowed";
    public const string TelegramCheckUnavailable = "telegram_check_unavailable";

    // The native engine (ediabasd) only.
    public const string CableUnsupported = "cable_unsupported";
    public const string CablePermission = "cable_permission";
    public const string FrameRefused = "frame_refused";
    public const string NeedsCar = "needs_car";
    public const string VariantChanged = "variant_changed";

    public const string PathNotAllowed = "path_not_allowed";
    public const string FileNotFound = "file_not_found";
    public const string WindowNotFound = "window_not_found";
    public const string WindowMinimized = "window_minimized";
    public const string DesktopUnavailable = "desktop_unavailable";
    public const string CaptureBusy = "capture_busy";
    public const string CaptureFailed = "capture_failed";

    public static ErrorBody Create(string code, string message, object? details = null) =>
        new(new ErrorDetail(code, message, details));

    /// <summary>HTTP status for a code; 500 for anything unknown.</summary>
    public static int Status(string code) => code switch
    {
        BadRequest => 400,
        Unauthorized => 401,
        Forbidden or JobNotAllowed or JobNeedsReview or PathNotAllowed or FrameRefused or TelegramNotAllowed => 403,
        NotFound or EcuNotFound or JobNotFound or TableNotFound or FileNotFound or WindowNotFound => 404,
        SgbdUnreadable => 422,
        MethodNotAllowed => 405,
        CableInUse or WindowMinimized or NeedsCar or VariantChanged => 409,
        EdiabasError or CableNotFound or CableUnsupported or CablePermission => 502,
        EdiabasUnavailable or NotRun or DesktopUnavailable or CaptureBusy or TelegramCheckUnavailable => 503,
        CaptureFailed => 500,
        JobTimeout => 504,
        _ => 500,
    };
}

/// <summary>Formatting rules shared by every response.</summary>
public static class ApiFormat
{
    /// <summary>UTC, whole seconds, <c>Z</c> suffix: <c>2026-11-21T15:04:05Z</c>.</summary>
    public static string Timestamp(DateTimeOffset t) =>
        t.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);

    /// <summary>HWND as <c>0x</c> plus 8 upper-case hex digits (low 32 bits; HWNDs are 32-bit significant).</summary>
    public static string Handle(long hwnd) =>
        "0x" + unchecked((uint)hwnd).ToString("X8", CultureInfo.InvariantCulture);
}

/// <summary>JSON settings for every response: camelCase, explicit nulls, compact.</summary>
public static class ApiJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.Never,
        WriteIndented = false,
    };

    public const string ContentType = "application/json; charset=utf-8";

    public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);

    public static byte[] SerializeToUtf8<T>(T value) => JsonSerializer.SerializeToUtf8Bytes(value, Options);
}
