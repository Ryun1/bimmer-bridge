using EdiabasAgent.Core;
using Microsoft.AspNetCore.Http;

namespace EdiabasAgent;

/// <summary>
/// What the handlers share with each other: the strict query parser, the request's audit record
/// (which the pipeline reads for the audit line), and the audit target (what was asked for: a log
/// path or a <c>window</c> value).
/// </summary>
internal static class HandlerSupport
{
    /// <summary>Key in <see cref="HttpContext.Items"/> for the request's <see cref="HandlerAudit"/>.</summary>
    public const string AuditKey = "ediabas-bridge.audit";

    /// <summary>Key in <see cref="HttpContext.Items"/> for the audit line's <c>target</c> field.</summary>
    public const string AuditTargetKey = "ediabas-bridge.audit-target";

    public static HandlerAudit Audit(HttpContext http)
    {
        var audit = new HandlerAudit();
        http.Items[AuditKey] = audit;
        return audit;
    }

    public static void Target(HttpContext http, string? target) => http.Items[AuditTargetKey] = target;

    public static Outcome<QueryValues> Query(HttpContext http, params string[] allowed) =>
        RequestParsing.ParseQuery(
            http.Request.Query.Select(kv => new KeyValuePair<string, IReadOnlyList<string?>>(kv.Key, kv.Value.ToArray())),
            allowed);

    public static Task Fail(HttpContext http, HandlerAudit audit, ApiFailure failure)
    {
        audit.ErrorCode = failure.Error.Code;
        return Responses.WriteFailure(http, failure);
    }
}

/// <summary>What a handler records for the request's audit line: the error code it answered with
/// and, for a refused log read, the path rule that refused it.</summary>
internal sealed class HandlerAudit
{
    /// <summary>The audit line's <c>rule</c>: why a log path was refused, else null.</summary>
    public string? Rule { get; set; }

    /// <summary>The error code the request was answered with, else null.</summary>
    public string? ErrorCode { get; set; }
}
