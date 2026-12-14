using System.Text.Json;
using System.Text.Json.Serialization;

namespace EdiabasAgent.Core;

// Response records for docs/api.md. Property order here is the JSON property order.

/// <summary><c>details</c> is null when there are none; otherwise one of the records in EdiabasModels.cs.</summary>
public sealed record ErrorDetail(string Code, string Message, object? Details);

public sealed record ErrorBody(ErrorDetail Error);

public sealed record ConflictingProcess(string Name, int Pid);

/// <summary>How many distinct <c>reviewedJobs</c> entries are pinned to a description, and how many are ignored (unpinned or malformed: they approve nothing).</summary>
public sealed record ApprovalCounts(int Pinned, int Ignored, IReadOnlyList<string> Entries, string Hash);

/// <summary>Error codes from docs/api.md and their HTTP status.</summary>
public static class ApiErrors
{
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

    public static ErrorBody Create(string code, string message, object? details = null) =>
        new(new ErrorDetail(code, message, details));

    /// <summary>HTTP status for a code; 500 for anything unknown.</summary>
    public static int Status(string code) => code switch
    {
        BadRequest => 400,
        JobNotAllowed or JobNeedsReview or FrameRefused or TelegramNotAllowed => 403,
        EcuNotFound or JobNotFound or TableNotFound => 404,
        SgbdUnreadable => 422,
        CableInUse or NeedsCar or VariantChanged => 409,
        EdiabasError or CableNotFound or CableUnsupported or CablePermission => 502,
        EdiabasUnavailable or NotRun or TelegramCheckUnavailable => 503,
        JobTimeout => 504,
        _ => 500,
    };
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
