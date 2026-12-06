using System.Runtime.InteropServices;

namespace Coverage;

/// Paths as the file system resolves them, for "FILE must be outside DIR": `coverage run`'s
/// --out, --calls and --trace and `census concepts --rows` (ruling R-outreal), as the Zig
/// runner's wouldBe and isInside (ediabasd/src/dev/run_jobs.zig).
public static class RealPaths
{
    [DllImport("libc", EntryPoint = "realpath", SetLastError = true)]
    static extern IntPtr RealPathNative([MarshalAs(UnmanagedType.LPUTF8Str)] string path, IntPtr resolved);

    [DllImport("libc", EntryPoint = "free")]
    static extern void Free(IntPtr p);

    /// realpath(3) of path, or null when it does not resolve (it does not exist).
    public static string? Of(string path)
    {
        var p = RealPathNative(path, IntPtr.Zero);
        if (p == IntPtr.Zero) return null;
        try { return Marshal.PtrToStringUTF8(p); }
        finally { Free(p); }
    }

    /// The path `path` would have once made: its real path when it resolves, else the real
    /// path of its folder (found the same way) and its name; "." is that folder, ".." its parent.
    public static string WouldBe(string path)
    {
        var full = Path.GetFullPath(path);
        var real = Of(full);
        if (real != null) return real;
        var trimmed = full.TrimEnd('/');
        var parent = Path.GetDirectoryName(trimmed);
        if (string.IsNullOrEmpty(parent)) return full;
        var name = Path.GetFileName(trimmed);
        var p = WouldBe(parent);
        return name switch
        {
            "." => p,
            ".." => Path.GetDirectoryName(p) ?? p,
            _ => Path.Combine(p, name),
        };
    }

    [DllImport("libSystem.Native", EntryPoint = "SystemNative_Stat", SetLastError = true)]
    static extern int StatNative([MarshalAs(UnmanagedType.LPUTF8Str)] string path, [Out] byte[] status);

    /// Whether `path`, links followed, is a regular file: not a device node, a FIFO, a socket or a
    /// folder, and not a link to one (as the Zig opener's kindOf judges it, ruling P4-R10 b). False
    /// when it does not resolve. Through .NET's own stat(2) (System.Native's SystemNative_Stat,
    /// whose FileStatus holds the platform's st_mode as its second int, at offset 4), so no
    /// platform's struct stat layout is assumed here. Nothing is opened.
    public static bool IsRegularFile(string path)
    {
        var status = new byte[512];
        if (StatNative(path, status) != 0) return false;
        return (BitConverter.ToInt32(status, 4) & 0xF000) == 0x8000;
    }

    /// Whether `path` is itself a symbolic link (not followed). On a path WouldBe gave, one that
    /// did not resolve: a link to nothing, or a loop.
    public static bool IsLink(string path) => new FileInfo(path).LinkTarget != null;

    /// Whether `path` is `dir` or inside it, both real paths, compared without ASCII case only,
    /// as the Zig tool compares them (a Mac's default volume ignores case; on Linux this refuses
    /// more, never less).
    public static bool IsInside(string dir, string path)
    {
        if (path.Length < dir.Length) return false;
        for (var i = 0; i < dir.Length; i++)
            if (AsciiLower(path[i]) != AsciiLower(dir[i])) return false;
        if (path.Length == dir.Length || dir.EndsWith('/')) return true;
        return path[dir.Length] == '/';
    }

    static char AsciiLower(char c) => c is >= 'A' and <= 'Z' ? (char)(c + 32) : c;
}
