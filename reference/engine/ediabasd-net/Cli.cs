using System.Text.Json;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace Ediabasd;

/// <summary>
/// <code>
/// ediabasd serve                                   JSON lines on stdin/stdout (the MCP server's way in)
/// ediabasd ecus [FILTER]
/// ediabasd describe ECU [JOB] [--filter X] [--no-comments]
/// ediabasd describe-file ECU [JOB] [--table T] [--filter X] [--code]
/// ediabasd job ECU JOB [--args A] [--results R] [--timeout N]
/// ediabasd health
/// ediabasd unlatch                                 clears a frame-gate refusal (the owner, in a terminal)
///   --config PATH on any command (default $XDG_CONFIG_HOME/bimmer-bridge/config.json)
/// </code>
/// Prints the response JSON indented. Exit 0 ok, 1 error response (or a latch that unlatch cannot
/// remove), 2 usage, 3 a job did not stop (stuck), 78 config error. Every command goes through the same service and policy.
/// <c>unlatch</c> is a command here only, never a stdio method: only the owner clears the latch.
/// </summary>
public static class Cli
{
    public const int Ok = 0;
    public const int ErrorResponse = 1;
    public const int Usage = 2;
    public const int ConfigError = 78;

    const string UsageText =
        "usage: ediabasd serve | ecus [FILTER] | describe ECU [JOB] [--filter X] [--no-comments] |\n" +
        "       describe-file ECU [JOB] [--table T] [--filter X] [--code] |\n" +
        "       job ECU JOB [--args A] [--results R] [--timeout N] | health | unlatch   [--config PATH]";

    static readonly JsonSerializerOptions Pretty = new(ApiJson.Options) { WriteIndented = true };

    /// The installed engine passes the first five arguments only (Program.Main). A dev build
    /// (reference/harness/ediabasd-replay) passes the extra config keys it accepts (devKeys, see
    /// <see cref="NativeConfig.Load"/>), its own host factory (makeHost; a
    /// <see cref="NativeConfigException"/> from it is a config error, exit 78) and a prefix
    /// for its audit lines' origin, so they cannot be read as the installed engine's, and a look
    /// at the state folder the config resolved to (checkState: the message to refuse with, a
    /// config error, or null), made right after the config loads, before any command
    /// (<c>unlatch</c> included) touches it. <c>unlatch</c> builds no host.
    public static int Run(string[] args, TextReader input, TextWriter output, TextWriter error, IReadOnlyDictionary<string, string?> env,
        IReadOnlyList<string>? devKeys = null, Func<NativeConfig, EdiabasdHost>? makeHost = null, string auditOriginPrefix = "",
        Func<NativeConfig, string?>? checkState = null)
    {
        var positional = new List<string>();
        var options = new Dictionary<string, string?>(StringComparer.Ordinal);
        for (var i = 0; i < args.Length; i++)
        {
            var a = args[i];
            if (a is "--no-comments" or "--code")
            {
                options[a] = null;
            }
            else if (a is "--config" or "--filter" or "--table" or "--args" or "--results" or "--timeout")
            {
                if (i + 1 >= args.Length)
                {
                    return UsageError(error, $"{a} needs a value");
                }

                options[a] = args[++i];
            }
            else if (a.StartsWith("--", StringComparison.Ordinal))
            {
                return UsageError(error, $"unknown option {a}");
            }
            else
            {
                positional.Add(a);
            }
        }

        if (positional.Count == 0)
        {
            return UsageError(error, "no command");
        }

        var command = positional[0];
        var rest = positional.Skip(1).ToList();
        string method;
        var p = new JsonObject();
        switch (command)
        {
            case "serve":
                if (rest.Count != 0) return UsageError(error, "serve takes no arguments");
                method = "serve";
                break;
            case "ecus":
                if (rest.Count > 1) return UsageError(error, "ecus takes at most a filter");
                method = "ecus";
                if (rest.Count == 1) p["filter"] = rest[0];
                break;
            case "describe":
                if (rest.Count is < 1 or > 2) return UsageError(error, "describe needs ECU and optionally JOB");
                method = "describe";
                p["ecu"] = rest[0];
                if (rest.Count == 2) p["job"] = rest[1];
                if (options.TryGetValue("--filter", out var f)) p["filter"] = f;
                if (options.ContainsKey("--no-comments")) p["comments"] = false;
                break;
            case "describe-file":
                if (rest.Count is < 1 or > 2) return UsageError(error, "describe-file needs ECU and optionally JOB");
                method = "describeFile";
                p["ecu"] = rest[0];
                if (rest.Count == 2) p["job"] = rest[1];
                if (options.TryGetValue("--table", out var tb)) p["table"] = tb;
                if (options.TryGetValue("--filter", out var ff)) p["filter"] = ff;
                if (options.ContainsKey("--code")) p["code"] = true;
                break;
            case "job":
                if (rest.Count != 2) return UsageError(error, "job needs ECU and JOB");
                method = "job";
                p["ecu"] = rest[0];
                p["job"] = rest[1];
                if (options.TryGetValue("--args", out var ar)) p["args"] = ar;
                if (options.TryGetValue("--results", out var re)) p["results"] = re;
                if (options.TryGetValue("--timeout", out var t))
                {
                    if (!int.TryParse(t, out var seconds)) return UsageError(error, "--timeout needs a whole number of seconds");
                    p["timeoutSeconds"] = seconds;
                }

                break;
            case "health":
            case "unlatch":
                if (rest.Count != 0) return UsageError(error, $"{command} takes no arguments");
                method = command;
                break;
            default:
                return UsageError(error, $"unknown command {command}");
        }

        var (config, errors) = NativeConfig.Load(options.GetValueOrDefault("--config"), env, devKeys);
        if (config is null)
        {
            foreach (var e in errors)
            {
                error.WriteLine("ediabasd: " + e);
            }

            return ConfigError;
        }

        if (checkState?.Invoke(config) is { } refusal)
        {
            error.WriteLine("ediabasd: " + refusal);
            return ConfigError;
        }

        if (method == "unlatch")
        {
            return Unlatch(new RefusalLatch(config.LatchPath), output, error);
        }

        EdiabasdHost made;
        try
        {
            made = makeHost != null ? makeHost(config) : new EdiabasdHost(config);
        }
        catch (NativeConfigException ex)
        {
            error.WriteLine("ediabasd: " + ex.Message);
            return ConfigError;
        }

        using var host = made;
        if (method == "serve")
        {
            var server = new StdioServer(new Front(host, new AuditLog(config.AuditPath, auditOriginPrefix + "stdio")), host);
            return server.Run(input, output);
        }

        var front = new Front(host, new AuditLog(config.AuditPath, auditOriginPrefix + "cli"));
        using var doc = JsonDocument.Parse(p.ToJsonString());
        var r = front.Handle(method, doc.RootElement);
        var body = r.Ok
            ? JsonSerializer.SerializeToNode(r.Result, r.Result?.GetType() ?? typeof(object), Pretty)
            : JsonSerializer.SerializeToNode(new ErrorBody(r.Error!), Pretty);
        // A job's answer says what it sent (S5): sent after the result's keys or error.
        if (r.Sent is { } sent)
        {
            if (body is not JsonObject o) throw new InvalidOperationException("a job's answer is not an object");
            o["sent"] = JsonSerializer.SerializeToNode(sent, Pretty);
        }

        output.WriteLine(body!.ToJsonString(Pretty));
        output.Flush();
        if (host.Stuck)
        {
            host.Api.LatchIfRefused();
            return StdioServer.StuckExitCode;
        }

        return r.Ok ? Ok : ErrorResponse;
    }

    /// Prints what the gate refused and clears it; needs neither the cable nor libkline. A latch
    /// file that cannot be removed is an error (exit 1), and the latch stays.
    static int Unlatch(RefusalLatch latch, TextWriter output, TextWriter error)
    {
        var info = latch.Current;
        if (info is null)
        {
            output.WriteLine($"ediabasd: not latched ({latch.FilePath})");
        }
        else
        {
            output.WriteLine(JsonSerializer.Serialize(info, Pretty));
            output.Flush();
            try
            {
                latch.Clear();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                error.WriteLine($"ediabasd: cannot remove {latch.FilePath}: {(ex.InnerException ?? ex).Message}");
                error.Flush();
                return ErrorResponse;
            }

            output.WriteLine($"ediabasd: removed {latch.FilePath}");
        }

        output.Flush();
        return Ok;
    }

    static int UsageError(TextWriter error, string message)
    {
        error.WriteLine("ediabasd: " + message);
        error.WriteLine(UsageText);
        return Usage;
    }
}
