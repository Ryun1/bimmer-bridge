using System.Globalization;
using System.Text.Json;
using EdiabasAgent.Core;
using EdiabasLib.Native;

namespace Ediabasd;

/// <summary>
/// What the frame gate refused first. <c>At</c> is UTC, ISO 8601 with seconds; <c>Ecu</c> and
/// <c>Job</c> are the request's (<c>Job</c> is <c>ENDE</c> for a refusal found when the live
/// instance closed); <c>What</c> is <c>send</c>, <c>concept</c> or <c>break</c>, or <c>mac</c> or
/// <c>mac_check</c> in a latch the Mac server wrote; <c>Concept</c>
/// is four hex digits or null; <c>Frame</c> is the frame as it reached libkline, checksum included.
/// </summary>
public sealed record LatchInfo(string At, string? Ecu, string? Job, string What, string Reason, string? Concept, string Frame, int FrameLength)
{
    /// What a latch file that cannot be read or parsed stands for: a latch all the same.
    public static LatchInfo Unreadable { get; } = new("", null, null, "latch", "latch_file_unreadable", null, "", 0);

    /// The latch for a cable's refusal; a missing refusal detail gives a send for an unknown reason.
    public static LatchInfo From(KlineRefusal? r, string? ecu, string? job) => new(
        DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture),
        ecu,
        job,
        r?.What ?? "send",
        r?.Reason ?? "unknown",
        r?.Concept is uint c ? c.ToString("X4", CultureInfo.InvariantCulture) : null,
        r?.FrameHex ?? "",
        r?.FrameLength ?? 0);

    /// The <c>frame_refused</c> answer every job gets while latched. A latch the Mac server wrote
    /// (<c>What</c> <c>mac</c> or <c>mac_check</c>, README D72) is worded as the Mac's, and a send
    /// libkline could not record (<c>not_recorded</c>, README D73) as the cable layer's.
    public ApiFailure Failure()
    {
        var at = At.Length > 0 ? " at " + At : "";
        var during = string.Join(" ", new[] { Ecu, Job }.Where(s => !string.IsNullOrEmpty(s)));
        during = during.Length > 0 ? " during " + during : "";
        var cause = What switch
        {
            "mac" => $"the Mac server latched it ({Reason})",
            "mac_check" => $"the Mac's own telegram check refused a frame the engine sent ({Reason})",
            "send" when Reason == "not_recorded" => "the cable layer could not record a send, so it refused it (not_recorded)",
            _ => $"the frame gate refused a {What} ({Reason})",
        };
        return ApiFailure.Of(
            ApiErrors.FrameRefused,
            $"The bridge stopped using the cable{at}: {cause}{during}. Every job is refused until the owner runs \"ediabasd unlatch\" in a terminal.",
            new FrameRefusalDetails(What, Reason, Concept, Frame, Latched: true));
    }
}

/// <summary>
/// A frame-gate refusal outlives the request and the process: once set, every later job is
/// refused until the owner clears it (<c>ediabasd unlatch</c>). Set keeps the first refusal.
/// Safe to call from the job's worker thread and the caller's thread.
/// </summary>
public interface IRefusalLatch
{
    LatchInfo? Current { get; }

    void Set(LatchInfo info);

    /// Clears the latch; whether there was one. Throws IOException or
    /// UnauthorizedAccessException when a latch file is there and cannot be removed; the latch
    /// then stays.
    bool Clear();
}

/// <summary>
/// The latch as a file (<c>&lt;StateDir&gt;/latch.json</c>), read on every check so an unlatch
/// from another process takes effect at once. Written through a temp file and a rename, mode
/// 0600. A file that exists but cannot be read or parsed (or cannot be reached) is a latch: the
/// bridge must not take a damaged file for permission to use the cable again.
/// Set keeps the refusal in memory instead, and says so on stderr, when the write fails or the
/// file cannot be read (an unreadable file is left as it is), so this process stays latched
/// even once the directory is readable with no file in it; that latch lasts only as long as
/// this process.
/// </summary>
public sealed class RefusalLatch(string path) : IRefusalLatch
{
    static readonly JsonSerializerOptions Json = new(ApiJson.Options) { WriteIndented = true };

    readonly object _lock = new();

    // The refusal this process could not write to the file, or met while it could not be read.
    LatchInfo? _unwritten;

    /// The latch file's path.
    public string FilePath => path;

    public LatchInfo? Current
    {
        get
        {
            lock (_lock)
            {
                return Read() ?? _unwritten;
            }
        }
    }

    public void Set(LatchInfo info)
    {
        lock (_lock)
        {
            var file = Read();
            if (_unwritten != null || (file != null && !ReferenceEquals(file, LatchInfo.Unreadable)))
            {
                return;
            }

            if (file != null)
            {
                // The file cannot be read: it is neither overwritten nor taken as the first refusal.
                _unwritten = info;
                Console.Error.WriteLine($"ediabasd: warning: cannot read the refusal latch {path}; the refusal is kept in memory and this process stays latched until it exits");
                return;
            }

            try
            {
                Write(info);
            }
            catch (Exception ex)
            {
                // Never thrown on: Set runs on the job's worker thread and before the cable is closed.
                _unwritten = info;
                Console.Error.WriteLine($"ediabasd: warning: cannot write the refusal latch {path} ({ex.GetType().Name}: {ex.Message}); this process stays latched until it exits");
            }
        }
    }

    void Write(LatchInfo info)
    {
        var dir = Path.GetDirectoryName(Path.GetFullPath(path))!;
        OwnerOnly.CreateDirectory(dir);
        var temp = Path.Combine(dir, $".latch-{Guid.NewGuid():N}.tmp");
        var options = OwnerOnly.Options(FileMode.CreateNew);

        try
        {
            using (var f = new FileStream(temp, options))
            {
                JsonSerializer.Serialize(f, info, Json);
            }

            File.Move(temp, path, overwrite: true);
        }
        finally
        {
            File.Delete(temp);
        }
    }

    public bool Clear()
    {
        lock (_lock)
        {
            var had = (Read() ?? _unwritten) != null;
            try
            {
                File.Delete(path);
            }
            catch (DirectoryNotFoundException)
            {
                // No state directory: there is no file to remove.
            }

            _unwritten = null;
            return had;
        }
    }

    /// Null only when the file is not there; any other failure to read it is
    /// <see cref="LatchInfo.Unreadable"/> itself.
    LatchInfo? Read()
    {
        try
        {
            var info = JsonSerializer.Deserialize<LatchInfo>(File.ReadAllText(path), ApiJson.Options);
            return info is { At: not null, What: not null, Reason: not null, Frame: not null } ? info : LatchInfo.Unreadable;
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or NotSupportedException)
        {
            return LatchInfo.Unreadable;
        }
    }
}

/// The latch in memory, for hosts with no state directory (tests): the same rules, gone with the process.
public sealed class MemoryLatch : IRefusalLatch
{
    readonly object _lock = new();
    LatchInfo? _info;

    public LatchInfo? Current
    {
        get
        {
            lock (_lock)
            {
                return _info;
            }
        }
    }

    public void Set(LatchInfo info)
    {
        lock (_lock)
        {
            _info ??= info;
        }
    }

    public bool Clear()
    {
        lock (_lock)
        {
            var had = _info != null;
            _info = null;
            return had;
        }
    }
}
