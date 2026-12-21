using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Ediabasd;
using EdiabasLib;
using EdiabasLib.Native;

namespace EdiabasdReplay;

/// <summary>
/// ediabasd-replay: the .NET engine's CLI and stdio front (reference/engine/ediabasd-net, unchanged) on a
/// libkline recording in place of the cable, for golden files and engine comparisons. Its config
/// is the installed engine's plus two keys: <c>"replay"</c> (required: a recording file, which
/// every open replays from its first event, or a folder whose <c>*.jsonl</c> files the opens take
/// in ordinal name order, one each, every open past the last failing as no device) and
/// <c>"replayStrict"</c> (optional, true or false). "An open" is one live instance: one per
/// request that runs a live job. It refuses to start unless the state folder its config resolves
/// to (<c>stateDir</c>, else XDG_STATE_HOME's, else HOME's) is a folder of its own (not the
/// default one; empty or absent, when it writes the marker file <c>replay-build</c> there, or
/// holding that marker), judged right after the config loads and before any command touches it,
/// so a recording's refusal never latches the installed engine, whatever state folder that one
/// runs with, and its <c>unlatch</c> never clears a real latch; its audit lines' origin is <c>replay-stdio</c> or
/// <c>replay-cli</c>. Health's cable is <c>{"state": "replay", "port": &lt;the source&gt;}</c>.
/// </summary>
public static class Program
{
    public const string StateRequired = "config: this is a replay build; set stateDir (or XDG_STATE_HOME) to a folder of its own";

    public const string ReplayRequired = "config: this is a replay build; \"replay\" is required";

    public const string StrictNotBoolean = "config: \"replayStrict\" must be true or false";

    public const string StateNotOwn = "config: this is a replay build; its state folder is not a replay build's own (it is not empty and holds no replay-build marker): set stateDir (or XDG_STATE_HOME) to an empty folder";

    /// The file a replay build writes into an empty or absent state folder when it first uses
    /// it; a state folder that is not empty is taken only if it holds this file.
    public const string Marker = "replay-build";

    /// What a lenient replay's recording (recordDir) holds after a mismatch; the coverage
    /// runner's RecordingNames.LacksSends, word for word (ReplayBuildTests holds them equal).
    public const string LacksSends = "the recording written lacks this send and every later send of the session (the other calls are written): do not replay it strictly";

    static readonly string[] DevKeys = ["replay", "replayStrict"];

    public static int Main(string[] args)
    {
        var utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        var stdout = new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = false };
        var stdin = new StreamReader(Console.OpenStandardInput(), utf8);
        try
        {
            return Run(args, stdin, stdout, Console.Error, NativeConfig.ProcessEnv());
        }
        finally
        {
            stdout.Flush();
        }
    }

    /// Main's work, with its streams and environment given (the tests run it in process). The
    /// state folder the config resolved to is checked (CheckState) right after the config
    /// loads, before any command, <c>unlatch</c> included, touches a file.
    public static int Run(string[] args, TextReader input, TextWriter output, TextWriter error, IReadOnlyDictionary<string, string?> env)
    {
        var home = env.TryGetValue("HOME", out var h) ? h : null;
        return Cli.Run(args, input, output, error, env, DevKeys, config => MakeHost(config, error), "replay-", config => CheckState(config, home));
    }

    /// The state folder the config resolved to, whichever source gave it: not the default one
    /// under HOME (the given environment's, nor this process's), and a replay build's own
    /// (ClaimStateDir). The message to refuse with, or null.
    internal static string? CheckState(NativeConfig config, string? home)
    {
        if (!OwnStateDir(config.StateDir, [home, Environment.GetEnvironmentVariable("HOME"), Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)]))
        {
            return StateRequired;
        }

        return ClaimStateDir(config.StateDir) ? null : StateNotOwn;
    }

    /// The host Cli.Run uses: the installed engine's, with the recording as its cable, health's
    /// cable the source, and no holder lookup. Throws NativeConfigException (exit 78) for a
    /// missing or bad "replay", a "replayStrict" that is not a boolean, or a state folder that
    /// is the default one or not a replay build's own. error gets the replay's "ediabasd: recording:" lines.
    public static EdiabasdHost MakeHost(NativeConfig config, TextWriter error)
    {
        if (!OwnStateDir(config.StateDir, [Environment.GetEnvironmentVariable("HOME"), Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)]))
        {
            throw new NativeConfigException(StateRequired);
        }

        if (!ClaimStateDir(config.StateDir))
        {
            throw new NativeConfigException(StateNotOwn);
        }

        var source = ReplaySource.FromConfig(config, error);
        return new EdiabasdHost(config, source.Next, cableHolders: _ => [], cableHealth: () => new CableHealth("replay", source.Source, null, []));
    }

    /// Whether stateDir is a replay build's own: absent or empty (then it is created and gets the
    /// marker), or holding the marker, a regular file (a marker that is a link or a folder is
    /// not the build's own). A folder that holds anything else without the marker is another
    /// engine's (the installed one may run with any XDG_STATE_HOME): nothing in it is created or
    /// changed. Anything that cannot be read or written is not the build's own; a folder this
    /// call created is removed again when its marker cannot be written. writeMarker is for
    /// tests (a write that fails).
    internal static bool ClaimStateDir(string stateDir, Action<string>? writeMarker = null)
    {
        var created = new List<string>();
        try
        {
            var marker = Path.Combine(stateDir, Marker);
            if (Directory.Exists(stateDir))
            {
                var entries = Directory.EnumerateFileSystemEntries(stateDir).ToList();
                var markerInfo = new FileInfo(marker);
                if (markerInfo.Exists || markerInfo.LinkTarget != null || Directory.Exists(marker))
                {
                    return markerInfo.Exists && markerInfo.LinkTarget == null;
                }

                if (entries.Count > 0)
                {
                    return false;
                }
            }
            else if (File.Exists(stateDir) || new FileInfo(stateDir).LinkTarget != null)
            {
                return false;
            }
            else
            {
                // The folders this call is about to create, deepest first.
                for (var d = Path.GetFullPath(stateDir); !string.IsNullOrEmpty(d) && !Directory.Exists(d) && !File.Exists(d); d = Path.GetDirectoryName(d))
                {
                    created.Add(d);
                }
            }

            Directory.CreateDirectory(stateDir);
            (writeMarker ?? (m => File.WriteAllText(m, "this state folder belongs to an ediabasd replay build\n")))(marker);
            return true;
        }
        catch (Exception)
        {
            // Only the folders this call made, and only while empty: never anything else.
            foreach (var d in created)
            {
                try
                {
                    Directory.Delete(d, recursive: false);
                }
                catch (Exception)
                {
                    break;
                }
            }

            return false;
        }
    }

    /// stateDir is an absolute path that is not the default folder under any absolute home given,
    /// compared after resolving links and ignoring case: anything else would let a replay build
    /// read and write the owner's state.
    static bool OwnStateDir(string stateDir, string?[] homes)
    {
        if (string.IsNullOrEmpty(stateDir) || !Path.IsPathRooted(stateDir))
        {
            return false;
        }

        var state = RealPath(stateDir);
        foreach (var home in homes)
        {
            if (!string.IsNullOrEmpty(home) && Path.IsPathRooted(home)
                && string.Equals(state, RealPath(Path.Combine(home, ".local", "state", NativeConfig.AppDir)), StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
        }

        return true;
    }

    /// The absolute path with every link along it that exists resolved; the rest as written.
    static string RealPath(string path, int depth = 0)
    {
        var full = Path.GetFullPath(path);
        var root = Path.GetPathRoot(full) ?? "/";
        var current = root;
        foreach (var part in full[root.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            var next = Path.Combine(current, part);
            try
            {
                var info = new FileInfo(next);
                if (depth < 32 && info.LinkTarget != null && info.ResolveLinkTarget(returnFinalTarget: true) is { } target)
                {
                    next = RealPath(target.FullName, depth + 1);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // Unreadable: compared as written.
            }

            current = next;
        }

        return Path.TrimEndingDirectorySeparator(current);
    }
}

/// The config's "replay" and "replayStrict", and the cable each open gets.
sealed class ReplaySource
{
    readonly string? _file;
    readonly string[] _files;
    readonly bool _strict;
    readonly string? _recordDir;
    readonly TextWriter _error;
    int _opens;

    ReplaySource(string source, string? file, string[] files, bool strict, string? recordDir, TextWriter error)
    {
        Source = source;
        _file = file;
        _files = files;
        _strict = strict;
        _recordDir = recordDir;
        _error = error;
    }

    /// The "replay" value as written: health's port.
    public string Source { get; }

    /// Validates the dev keys NativeConfig returned unvalidated. "replay" must name a regular
    /// file or a folder (a link is followed and its target judged); every *.jsonl taken from a
    /// folder must be a regular file too. Anything else (a device node, a FIFO, a socket) is
    /// refused here, never handed to libkline, whose recording open would open it as it is.
    public static ReplaySource FromConfig(NativeConfig config, TextWriter error)
    {
        if (!config.Dev.TryGetValue("replay", out var replay) || replay.ValueKind != JsonValueKind.String || string.IsNullOrEmpty(replay.GetString()))
        {
            throw new NativeConfigException(Program.ReplayRequired);
        }

        var strict = false;
        if (config.Dev.TryGetValue("replayStrict", out var s))
        {
            if (s.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            {
                throw new NativeConfigException(Program.StrictNotBoolean);
            }

            strict = s.GetBoolean();
        }

        var source = replay.GetString()!;
        switch (FileKind.Of(source))
        {
            case FileKind.Kind.Regular:
                return new ReplaySource(source, source, [], strict, config.RecordDir, error);
            case FileKind.Kind.Directory:
                string[] files;
                try
                {
                    files = Directory.GetFiles(source, "*.jsonl", new EnumerationOptions { MatchCasing = MatchCasing.CaseSensitive, MatchType = MatchType.Simple });
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    throw new NativeConfigException(Program.ReplayRequired);
                }

                Array.Sort(files, StringComparer.Ordinal);
                if (files.Any(f => FileKind.Of(f) != FileKind.Kind.Regular))
                {
                    throw new NativeConfigException(Program.ReplayRequired);
                }

                return new ReplaySource(source, null, files, strict, config.RecordDir, error);
            default:
                throw new NativeConfigException(Program.ReplayRequired);
        }
    }

    /// The cable factory: called once per live instance (one per request that runs a live job).
    /// A recording that is no longer a regular file, and every open past a folder's last file,
    /// get a cable whose open fails as no device and opens nothing.
    public ILiveCable Next()
    {
        var n = Interlocked.Increment(ref _opens) - 1;
        var path = _file ?? (n < _files.Length ? _files[n] : null);
        if (path != null && FileKind.Of(path) != FileKind.Kind.Regular)
        {
            _error.WriteLine($"ediabasd: recording: {path} is not a regular file now; this open fails as no device");
            _error.Flush();
            path = null;
        }

        return new ReplayCable(path, _strict, _recordDir, _error);
    }
}

/// LiveCable's replay, with the strict option and recordDir, saying on stderr how the replay
/// went when the live instance closes it. path null: libkline is given an empty path, which it
/// fails as no device before it opens or records anything.
sealed class ReplayCable : ILiveCable
{
    readonly KlineInterface _iface;
    readonly string? _path;
    readonly bool _strict;
    readonly string? _recordDir;
    readonly TextWriter _error;
    bool _disposed;

    public ReplayCable(string? path, bool strict, string? recordDir, TextWriter error)
    {
        _path = path;
        _strict = strict;
        _recordDir = path == null ? null : recordDir;
        _error = error;
        _iface = new KlineInterface(KlineTransport.Replay(path ?? "", strict, _recordDir)) { ComPort = "replay" };
    }

    public EdInterfaceBase Interface => _iface;

    public KlineReason Reason => _iface.Transport.LastReason;

    public void ClearReason() => _iface.Transport.ClearReason();

    public KlineRefusal? Refusal => _iface.Transport.Refusal;

    public Action<KlineRefusal?>? OnRefused
    {
        get => _iface.Transport.OnRefused;
        set => _iface.Transport.OnRefused = value;
    }

    public void Cancel() => _iface.Transport.Cancel();

    public IReadOnlyList<KlineSentFrame> Sent => _iface.Transport.Sent;

    public bool SentComplete => _iface.Transport.SentComplete;

    public int Opens => _iface.Transport.Opens;

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        var transport = _iface.Transport;
        transport.Dispose();
        if (_path == null)
        {
            return;
        }

        if (transport.ReplayMismatch is { } mismatch)
        {
            _error.WriteLine("ediabasd: recording: " + mismatch);
            if (!_strict && _recordDir != null)
            {
                _error.WriteLine("ediabasd: recording: " + Program.LacksSends);
            }
        }

        if (_strict && transport.ReplayRemaining is var remaining and > 0)
        {
            _error.WriteLine($"ediabasd: recording: {remaining} events left in {Path.GetFileName(_path)}");
        }

        _error.Flush();
    }
}

/// The type of a file system entry, links followed, from the runtime's own stat shim (the
/// public file APIs on Unix do not tell a device node, FIFO or socket from a regular file).
/// Anything it cannot tell is Other, which every caller refuses.
static class FileKind
{
    public enum Kind { Other, Regular, Directory }

    const int TypeMask = 0xF000;
    const int RegularType = 0x8000;
    const int DirectoryType = 0x4000;

    // System.Native's FileStatus begins with int32 Flags, then int32 Mode (st_mode as the OS
    // gives it; S_IFMT and its types are the same on macOS and Linux). The buffer is larger
    // than the whole struct.
    [DllImport("libSystem.Native", EntryPoint = "SystemNative_Stat")]
    static extern int Stat([MarshalAs(UnmanagedType.LPUTF8Str)] string path, [Out] byte[] status);

    public static Kind Of(string path)
    {
        try
        {
            var status = new byte[512];
            if (Stat(path, status) != 0)
            {
                return Kind.Other;
            }

            return (BitConverter.ToInt32(status, 4) & TypeMask) switch
            {
                RegularType => Kind.Regular,
                DirectoryType => Kind.Directory,
                _ => Kind.Other,
            };
        }
        catch (Exception)
        {
            // Whatever the shim or the marshalling throws: refused, never a crash.
            return Kind.Other;
        }
    }
}
