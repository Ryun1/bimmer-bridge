namespace Ediabasd;

/// What a group file (.grp) resolved to at the car, keyed by group name and the .grp file's
/// SHA-256, so a describe can use the variant without reaching the car.
public interface IVariantCache
{
    string? Lookup(string group, string grpSha256);

    void Store(string group, string grpSha256, string variant);
}

/// A cache that never holds anything.
public sealed class NoVariantCache : IVariantCache
{
    public string? Lookup(string group, string grpSha256) => null;

    public void Store(string group, string grpSha256, string variant) { }
}

/// The variant cache on disk: <c>{"&lt;GROUP&gt;": {"sha256": "...", "variant": "..."}}</c>.
/// Group names are upper-cased (ASCII letters only, as the Zig engine reads them). A changed
/// .grp hash is a miss, and the entry is replaced at the next live resolution. A file that
/// cannot be read counts as empty, and so does one naming a group twice in any ASCII case or
/// giving a key of an entry twice.
/// Writes are atomic (temp file, then rename) and best-effort: the cache only spares a describe
/// the car, so a write that fails is reported on stderr and the job goes on.
public sealed class VariantCache : IVariantCache
{
    sealed record Entry(string Sha256, string Variant);

    static readonly System.Text.Json.JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase,
        WriteIndented = true,
        // A key given twice fails the file (it then counts as empty), as in the Zig engine.
        AllowDuplicateProperties = false,
    };

    readonly string _path;
    readonly object _lock = new();

    public VariantCache(string path) => _path = path;

    public string? Lookup(string group, string grpSha256)
    {
        lock (_lock)
        {
            return Read().TryGetValue(Key(group), out var e) &&
                   string.Equals(e.Sha256, grpSha256, StringComparison.OrdinalIgnoreCase)
                ? e.Variant
                : null;
        }
    }

    public void Store(string group, string grpSha256, string variant)
    {
        lock (_lock)
        {
            var all = Read();
            all[Key(group)] = new Entry(grpSha256.ToLowerInvariant(), variant);
            try
            {
                var dir = Path.GetDirectoryName(_path);
                if (!string.IsNullOrEmpty(dir)) OwnerOnly.CreateDirectory(dir);
                var tmp = _path + ".tmp";
                // A leftover temp file from a crash would keep its old mode, so it is replaced.
                File.Delete(tmp);
                using (var f = new FileStream(tmp, OwnerOnly.Options(FileMode.CreateNew)))
                {
                    f.Write(System.Text.Encoding.UTF8.GetBytes(System.Text.Json.JsonSerializer.Serialize(all, Json)));
                }

                File.Move(tmp, _path, overwrite: true);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                Console.Error.WriteLine($"ediabasd: warning: cannot write the variant cache {_path} ({ex.GetType().Name}: {ex.Message}); {Key(group)} is not remembered");
            }
        }
    }

    /// A group name with its ASCII letters upper-cased.
    static string Key(string group) =>
        string.Create(group.Length, group, (span, g) =>
        {
            for (var i = 0; i < g.Length; i++) span[i] = char.IsAsciiLetterLower(g[i]) ? (char)(g[i] - 32) : g[i];
        });

    Dictionary<string, Entry> Read()
    {
        try
        {
            if (!File.Exists(_path)) return new();
            var all = System.Text.Json.JsonSerializer.Deserialize<Dictionary<string, Entry>>(File.ReadAllText(_path), Json);
            var read = new Dictionary<string, Entry>();
            var groups = new HashSet<string>();
            foreach (var kv in all ?? new())
            {
                if (!groups.Add(Key(kv.Key)))
                {
                    // One group given twice: no answer rather than a guess.
                    return new();
                }

                if (kv.Value is { Sha256: not null, Variant: not null })
                {
                    read[Key(kv.Key)] = kv.Value;
                }
            }

            return read;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
        {
            return new();
        }
    }
}
