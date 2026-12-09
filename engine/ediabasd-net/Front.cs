using System.Diagnostics;
using System.Reflection;
using System.Text;
using System.Text.Json;
using EdiabasAgent.Core;
using EdiabasLib.Native;

namespace Ediabasd;

/// One request's answer: a result body (as docs/api.md defines it for the matching endpoint)
/// or an error.
public sealed record FrontResponse(bool Ok, object? Result, ErrorDetail? Error)
{
    public static FrontResponse Success(object result) => new(true, result, null);

    public static FrontResponse Failure(ApiFailure f) => new(false, null, f.Error);
}

/// State: absent, free, locked, several, unsupported or unknown. Latency: what the last live
/// session's open applied ("1ms", "16ms", "unsupported"), null before any in this process.
/// Holders: this user's other processes that have the port open (libkline sees no other
/// user's); empty when there are none, no single port, or the lookup failed.
public sealed record CableHealth(string State, string? Port, string? Latency, IReadOnlyList<CableHolder> Holders);

/// The rule version and allow-list hash (first 12 hex digits) libkline's frame gate enforces,
/// null when it could not be asked; Matches when both are this engine's own.
public sealed record GateHealth(int? RuleVersion, string? List, bool Matches);

/// Latch: the frame-gate refusal that stops every job until the owner runs <c>ediabasd unlatch</c>; null when clear.
/// Approvals: the <c>reviewedJobs</c> list in force, as the last request read it.
/// ApprovalsProblem: why the config could not be re-read (Approvals is then the last good
/// list); null when the last re-read was good or the config is never re-read.
/// LatchPath: the latch file this process reads and writes; null for a latch kept in memory.
/// StateDir: the configured state folder LatchPath is in (the audit log's too), as the config
/// holds it (not normalised, so the Zig engine gives the same string), null with no latch file.
/// StateDirFrom: <c>"config"</c> when the config's <c>stateDir</c> gave StateDir, else
/// <c>"environment"</c>; null where StateDir is. TraceDir and
/// RecordDir: the config's <c>traceDir</c> and <c>recordDir</c> as written, null when not set
/// (whether the folder exists is not checked here).
public sealed record NativeHealth(string Engine, string Version, string Kline, string EcuPath, CableHealth Cable, int? PolicyVersion, string? PolicySha256, LatchInfo? Latch, GateHealth Gate, ApprovalCounts Approvals, string? ApprovalsProblem, string? LatchPath, string? StateDir, string? StateDirFrom, string? TraceDir, string? RecordDir);

/// <summary>
/// Dispatches the stdio and CLI methods to EdiabasService: <c>ecus</c>, <c>describe</c>,
/// <c>describeFile</c>, <c>job</c>, <c>jobs</c>, <c>health</c>. Sets the API's request mode first:
/// only job and jobs may reach the car, and both are refused while a frame-gate refusal is
/// latched or while libkline's gate is not this engine's own. One audit line per request (and
/// one per batch item). <c>unlatch</c> is a CLI command only, never a method here.
/// </summary>
public sealed class Front(EdiabasdHost host, AuditLog audit)
{
    public static string Version { get; } =
        typeof(Front).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "0.0.0";

    static readonly string[] NoKeys = [];
    static readonly string[] EcusKeys = ["filter"];
    static readonly string[] DescribeKeys = ["ecu", "job", "filter", "comments"];
    static readonly string[] DescribeFileKeys = ["ecu", "job", "table", "filter", "code", "detail"];

    public FrontResponse Handle(string? method, JsonElement? parameters)
    {
        var sw = Stopwatch.StartNew();
        var a = new RequestAudit();
        FrontResponse r;
        try
        {
            host.RefreshApprovals();
            r = Dispatch(method, parameters, a);
        }
        catch (Exception ex)
        {
            host.Log.Warn($"{method}: {ex.GetType().Name}: {ex.Message}");
            r = FrontResponse.Failure(ApiFailure.Of(ApiErrors.InternalError, "ediabasd failed while handling the request; see its stderr."));
        }

        var code = r.Error?.Code;
        var status = r.Ok ? 200 : ApiErrors.Status(code!);
        var name = string.IsNullOrEmpty(method) ? "-" : method;
        audit.Write(DateTimeOffset.UtcNow, name, status, code, sw.ElapsedMilliseconds, a.Ecu, a.Job, a.Rule);
        foreach (var item in a.Items)
        {
            audit.Write(DateTimeOffset.UtcNow, $"{name}[{item.Index}]", status, item.ErrorCode, item.DurationMs, item.Ecu, item.Job, item.Rule);
        }

        return r;
    }

    FrontResponse Dispatch(string? method, JsonElement? p, RequestAudit a)
    {
        var ct = CancellationToken.None;
        switch (method)
        {
            case "ecus":
            {
                host.Api.Mode = RequestMode.Offline;
                if (!Params(p, EcusKeys, out var o, out var bad)) return bad!;
                if (!Str(o, "filter", out var filter, out bad)) return bad!;
                if (RequestParsing.CheckFilter(filter) is { } f) return FrontResponse.Failure(f);
                return Answer(host.Service.ListEcus(filter));
            }

            case "describe":
            {
                host.Api.Mode = RequestMode.Offline;
                if (!Params(p, DescribeKeys, out var o, out var bad)) return bad!;
                if (!Str(o, "ecu", out var ecu, out bad) || !Str(o, "job", out var job, out bad) || !Str(o, "filter", out var filter, out bad)) return bad!;
                a.Ecu = ecu;
                a.Job = job;
                if (ecu is null) return Bad("ecu", "ecu is required.");
                if (RequestParsing.CheckFilter(filter) is { } f) return FrontResponse.Failure(f);
                var comments = true;
                if (o.TryGetValue("comments", out var c))
                {
                    if (c.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return Bad("comments", "comments must be true or false.");
                    comments = c.GetBoolean();
                }

                return job is null
                    ? Answer(host.Service.DescribeList(ecu, filter, comments, a, ct))
                    : Answer(host.Service.DescribeJob(ecu, job, a, ct));
            }

            case "describeFile":
            {
                host.Api.Mode = RequestMode.Offline;
                if (!Params(p, DescribeFileKeys, out var o, out var bad)) return bad!;
                if (!Str(o, "ecu", out var ecu, out bad) || !Str(o, "job", out var job, out bad) || !Str(o, "table", out var table, out bad) || !Str(o, "filter", out var filter, out bad)) return bad!;
                a.Ecu = ecu;
                a.Job = job;
                if (ecu is null) return Bad("ecu", "ecu is required.");
                if (job is not null && table is not null) return Bad("table", "Give job or table, not both.");
                if (table is not null && (table.Length is < 1 or > 64 || !table.All(c => char.IsAsciiLetterOrDigit(c) || c == '_')))
                {
                    return Bad("table", "table must be a table name: letters, digits and _, 1 to 64 characters.");
                }

                if (RequestParsing.CheckFilter(filter) is { } f) return FrontResponse.Failure(f);
                var code = false;
                if (o.TryGetValue("code", out var c))
                {
                    if (c.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return Bad("code", "code must be true or false.");
                    code = c.GetBoolean();
                }

                if (code && table is not null) return Bad("code", "code applies to the job list or one job, not a table.");
                var detail = false;
                if (o.TryGetValue("detail", out var d))
                {
                    if (d.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return Bad("detail", "detail must be true or false.");
                    detail = d.GetBoolean();
                }

                if (detail && (job is not null || table is not null)) return Bad("detail", "detail applies to the job list, not one job or a table.");
                if (job is not null) return Answer(host.Service.DescribeJobFromFile(ecu, job, a, code));
                if (table is not null) return Answer(host.Service.ReadTableFromFile(ecu, table, filter, a));
                return Answer(host.Service.DescribeListFromFile(ecu, filter, a, code, detail));
            }

            case "job":
            {
                if (Latched() is { } latchedJob) return latchedJob;
                if (GateMismatch() is { } mismatchJob) return mismatchJob;
                host.Api.Mode = RequestMode.Live;
                var parsed = RequestParsing.ParseJob(Body(p));
                if (!parsed.Ok) return FrontResponse.Failure(parsed.Failure!);
                a.Ecu = parsed.Value!.Request.Ecu;
                a.Job = parsed.Value.Request.Job;
                return Answer(host.Service.RunJob(parsed.Value.Request, parsed.Value.TimeoutSeconds, a, ct));
            }

            case "jobs":
            {
                if (Latched() is { } latchedJobs) return latchedJobs;
                if (GateMismatch() is { } mismatchJobs) return mismatchJobs;
                host.Api.Mode = RequestMode.Live;
                var parsed = RequestParsing.ParseJobs(Body(p));
                if (!parsed.Ok) return FrontResponse.Failure(parsed.Failure!);
                return Answer(host.Service.RunJobs(parsed.Value!.Items, parsed.Value.TimeoutSeconds, a, ct));
            }

            case "health":
            {
                if (!Params(p, NoKeys, out _, out var bad)) return bad!;
                return FrontResponse.Success(Health());
            }

            default:
                return Bad("method", $"unknown method \"{AuditLine.Neutralise(method ?? "")}\"; use ecus, describe, describeFile, job, jobs or health.");
        }
    }

    /// Never opens the cable: its USB identity, a try-lock of its lock file and which
    /// processes have its device open only. A host with its own cable (a dev build's source)
    /// gives that, and libkline is asked for its version only.
    NativeHealth Health()
    {
        string kline;
        CableHealth cable;
        var latency = KlineTransport.LastOpenLatency;
        try
        {
            kline = KlineLibrary.Version();
            if (host.OwnCable is { } own)
            {
                cable = own();
            }
            else if (!string.IsNullOrEmpty(host.Config.Port))
            {
                cable = new CableHealth(KlineLibrary.CableState(host.Config.Port), host.Config.Port, latency, Holders(host.Config.Port));
            }
            else
            {
                var found = KlineLibrary.FindCable(out var count);
                var state = count switch { 0 => "absent", 1 => KlineLibrary.CableState(found), _ => "several" };
                cable = new CableHealth(state, found, latency, count == 1 ? Holders(found) : []);
            }
        }
        catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException or BadImageFormatException)
        {
            kline = "unavailable: " + ex.Message;
            cable = host.OwnCable is { } own ? own() : new CableHealth("unknown", host.Config.Port, latency, []);
        }

        var (ruleVersion, list) = host.GateIdentity;
        var gate = new GateHealth((int?)ruleVersion, list, host.GateProblem == null);
        var latchPath = (host.Latch as RefusalLatch)?.FilePath;
        return new NativeHealth("ediabasd-net", Version, kline, host.Config.EcuPath, cable, host.Policy.Version, host.Policy.Sha256, host.Latch.Current, gate, host.Approvals.Current.Counts,
            host.ApprovalsProblem, latchPath, latchPath == null ? null : host.Config.StateDir, latchPath == null ? null : host.Config.StateDirFrom, host.Config.TraceDir, host.Config.RecordDir);
    }

    bool _holdersWarned;

    /// Which of this user's other processes have port open; empty when the lookup fails,
    /// which is logged the first time only (health is polled).
    IReadOnlyList<CableHolder> Holders(string? port)
    {
        if (string.IsNullOrEmpty(port))
        {
            return [];
        }

        try
        {
            return host.CableHolders(port);
        }
        catch (Exception ex)
        {
            if (!_holdersWarned)
            {
                _holdersWarned = true;
                host.Log.Warn($"could not check which processes have {port} open: {ex.Message}");
            }

            return [];
        }
    }

    /// The answer to every job while a refusal is latched, else null.
    FrontResponse? Latched() =>
        host.Latch.Current is { } latch ? FrontResponse.Failure(latch.Failure()) : null;

    /// The answer to every job while libkline's frame gate is not this engine's own, else null.
    FrontResponse? GateMismatch() =>
        host.GateProblem is { } problem
            ? FrontResponse.Failure(ApiFailure.Of(
                ApiErrors.TelegramCheckUnavailable,
                $"The engine's frame gate is not this engine's own ({problem}), so nothing is sent. Rebuild ediabasd from one checkout.",
                new ReasonDetails("gate_mismatch")))
            : null;

    static FrontResponse Answer<T>(Outcome<T> o)
        where T : class =>
        o.Ok ? FrontResponse.Success(o.Value!) : FrontResponse.Failure(o.Failure!);

    static FrontResponse Bad(string parameter, string message) => FrontResponse.Failure(RequestParsing.Bad(parameter, message));

    static byte[] Body(JsonElement? p) =>
        p is { ValueKind: not JsonValueKind.Undefined } e ? Encoding.UTF8.GetBytes(e.GetRawText()) : "{}"u8.ToArray();

    static bool Params(JsonElement? p, string[] allowed, out Dictionary<string, JsonElement> o, out FrontResponse? bad)
    {
        o = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        bad = null;
        if (p is null || p.Value.ValueKind is JsonValueKind.Null or JsonValueKind.Undefined)
        {
            return true;
        }

        if (p.Value.ValueKind != JsonValueKind.Object)
        {
            bad = Bad("params", "params must be an object.");
            return false;
        }

        foreach (var prop in p.Value.EnumerateObject())
        {
            if (!allowed.Contains(prop.Name, StringComparer.Ordinal))
            {
                bad = Bad(prop.Name, $"unknown parameter \"{AuditLine.Neutralise(prop.Name)}\".");
                return false;
            }

            o[prop.Name] = prop.Value;
        }

        return true;
    }

    static bool Str(Dictionary<string, JsonElement> o, string name, out string? value, out FrontResponse? bad)
    {
        value = null;
        bad = null;
        if (!o.TryGetValue(name, out var e) || e.ValueKind == JsonValueKind.Null)
        {
            return true;
        }

        if (e.ValueKind != JsonValueKind.String)
        {
            bad = Bad(name, $"{name} must be a string.");
            return false;
        }

        value = e.GetString();
        return true;
    }
}
