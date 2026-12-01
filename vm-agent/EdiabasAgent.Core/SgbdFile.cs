namespace EdiabasAgent.Core;

/// <summary>An SGBD file (<c>.prg</c>, or a group <c>.grp</c>) could not be read as one.</summary>
public sealed class SgbdFormatException(string message) : Exception(message);

/// <summary>An argument or a result of a job, as the file describes it.</summary>
public sealed record SgbdParameter(string Name, string? Type, IReadOnlyList<string> Comment);

/// <summary>One job: its name in the job table and its description (the <c>JOBCOMMENT</c>
/// lines, arguments and results) from the info section.</summary>
public sealed record SgbdJob(string Name, IReadOnlyList<string> Comment, IReadOnlyList<SgbdParameter> Arguments, IReadOnlyList<SgbdParameter> Results);

/// <summary>One table: its column names and rows, every cell as text.</summary>
public sealed record SgbdTable(string Name, IReadOnlyList<string> Columns, IReadOnlyList<IReadOnlyList<string>> Rows);

/// <summary>
/// Reads an EDIABAS object file (BEST/2 SGBD) without EDIABAS: the job names, their
/// descriptions, arguments and results, and the tables. Nothing here loads EDIABAS, runs code
/// from the file or touches the cable; it only reads bytes.
///
/// Layout (checked against the E61's files on 2026-11-29; docs/api.md "Describe from the file"):
/// the file starts with <c>@EDIABAS OBJECT</c>; the header is plain, and from <c>0xA0</c> on
/// every byte is XOR <c>0xF7</c>. Three header fields hold offsets: <c>0x84</c> the table index,
/// <c>0x88</c> the job table, <c>0x90</c> the info section.
/// <list type="bullet">
/// <item>Job table: a plain int32 count, then 0x44-byte entries (name, NUL-padded to 0x40, then
/// the int32 offset of the job's code).</item>
/// <item>Info section (none when its header offset is negative, as EDIABAS reads it; the jobs
/// then have no descriptions): a plain int32 length, then that many bytes of Windows-1252 text, one
/// <c>KEY:value</c> per line: the file's own lines (<c>ECU:</c>, <c>REVISION:</c>, …), then per job
/// <c>JOBNAME:</c>, <c>JOBCOMMENT:</c>, <c>ARG:</c>/<c>ARGTYPE:</c>/<c>ARGCOMMENT:</c> and
/// <c>RESULT:</c>/<c>RESULTTYPE:</c>/<c>RESULTCOMMENT:</c>.</item>
/// <item>Table index: an int32 count (XORed, unlike the two above), then 0x50-byte entries
/// (name, NUL-padded to 0x40; int32 offset of the cells; int32 unused; int32 columns; int32
/// rows). The cells are NUL-terminated strings, the column names first, then row by row.</item>
/// </list>
/// Empty comment lines are dropped, as the agent drops empty values of <c>_JOBCOMMENTS</c>,
/// <c>_ARGUMENTS</c> and <c>_RESULTS</c>, so a description reads exactly as EDIABAS gives it
/// (and hashes the same for <c>reviewedJobs</c>).
/// </summary>
public sealed class SgbdFile
{
    public const int Xor = 0xF7;
    public const int PlainHeader = 0xA0;
    public const string Magic = "@EDIABAS OBJECT";

    /// <summary>Larger than any SGBD seen (the E61's largest is about 2.5 MB).</summary>
    public const int MaxFileBytes = 32 * 1024 * 1024;

    private const int JobEntry = 0x44;
    private const int TableEntry = 0x50;
    private const int NameField = 0x40;

    /// <summary>Plenty for any real file; a corrupt count must not allocate without bound.</summary>
    private const int MaxJobs = 20000;
    private const int MaxTables = 20000;
    private const int MaxCells = 4_000_000;

    private readonly byte[] _data;
    private readonly Dictionary<string, (int Offset, int Columns, int Rows)> _tableIndex;

    private readonly IReadOnlyList<(int Start, int End)> _codeRanges;

    private SgbdFile(byte[] data, IReadOnlyList<KeyValuePair<string, string>> info, IReadOnlyList<SgbdJob> jobs, IReadOnlyList<(int Start, int End)> codeRanges, Dictionary<string, (int, int, int)> tables, IReadOnlyList<string> tableNames)
    {
        _data = data;
        _codeRanges = codeRanges;
        Info = info;
        Jobs = jobs;
        _tableIndex = tables;
        TableNames = tableNames;
    }

    /// <summary>The file's own lines before the first job (<c>ECU</c>, <c>ORIGIN</c>,
    /// <c>REVISION</c>, <c>AUTHOR</c>, <c>ECUCOMMENT</c>, …), in file order.</summary>
    public IReadOnlyList<KeyValuePair<string, string>> Info { get; }

    /// <summary>In job-table order, which is the order EDIABAS's <c>_JOBS</c> gives.</summary>
    public IReadOnlyList<SgbdJob> Jobs { get; }

    /// <summary>In file order.</summary>
    public IReadOnlyList<string> TableNames { get; }

    /// <summary>The first value of an info key such as <c>ECU</c> or <c>REVISION</c>, else null.</summary>
    public string? InfoValue(string key) =>
        Info.FirstOrDefault(kv => string.Equals(kv.Key, key, StringComparison.OrdinalIgnoreCase)).Value;

    /// <summary>A job by name, case-insensitively, else null.</summary>
    public SgbdJob? Job(string name) =>
        Jobs.FirstOrDefault(j => string.Equals(j.Name, name, StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// The code of a job, decoded: the bytes from the job's code offset to the next greater
    /// distinct offset among all jobs, else to the job table. Jobs that share an offset share the
    /// bytes. Empty for an unknown name. Every offset was checked by <see cref="Parse"/>, so the
    /// range fits the file. Only reads bytes; nothing is run.
    /// </summary>
    public byte[] JobCode(string name)
    {
        var i = -1;
        for (var k = 0; k < Jobs.Count; k++)
        {
            if (string.Equals(Jobs[k].Name, name, StringComparison.OrdinalIgnoreCase))
            {
                i = k;
                break;
            }
        }

        if (i < 0)
        {
            return [];
        }

        var (start, end) = _codeRanges[i];
        return end <= start ? [] : new Reader(_data).Bytes(start, end - start);
    }

    /// <summary>A table by name, case-insensitively, else null. Throws
    /// <see cref="SgbdFormatException"/> when its cells do not fit the file.</summary>
    public SgbdTable? Table(string name)
    {
        var key = _tableIndex.Keys.FirstOrDefault(k => string.Equals(k, name, StringComparison.OrdinalIgnoreCase));
        if (key is null)
        {
            return null;
        }

        var (offset, columns, rows) = _tableIndex[key];
        var pos = offset;
        string Cell()
        {
            var end = pos;
            while (end < _data.Length && Plain(end) != 0)
            {
                end++;
            }

            if (end >= _data.Length)
            {
                throw new SgbdFormatException($"table {key} runs past the end of the file");
            }

            var s = Text(pos, end - pos);
            pos = end + 1;
            return s;
        }

        var header = new List<string>(columns);
        for (var c = 0; c < columns; c++)
        {
            header.Add(Cell());
        }

        var body = new List<IReadOnlyList<string>>(rows);
        for (var r = 0; r < rows; r++)
        {
            var row = new string[columns];
            for (var c = 0; c < columns; c++)
            {
                row[c] = Cell();
            }

            body.Add(row);
        }

        return new SgbdTable(key, header, body);
    }

    /// <summary>Parses the job table and the info section, and indexes the tables. Throws
    /// <see cref="SgbdFormatException"/> on anything that is not an SGBD file of this layout.</summary>
    public static SgbdFile Parse(byte[] data)
    {
        ArgumentNullException.ThrowIfNull(data);
        if (data.Length > MaxFileBytes)
        {
            throw new SgbdFormatException($"the file is larger than {MaxFileBytes} bytes");
        }

        if (data.Length < PlainHeader || Win1252.Encoding.GetString(data, 0, Magic.Length) != Magic)
        {
            throw new SgbdFormatException("not an EDIABAS object file");
        }

        var file = new Reader(data);
        var (jobNames, codeOffsets, jobTableAt) = ReadJobNames(file);
        // A job's code runs to the next greater distinct offset, else to the job table.
        var sorted = codeOffsets.Distinct().Order().ToList();
        var ranges = codeOffsets
            .Select(o =>
            {
                var next = sorted.BinarySearch(o) + 1;
                return (Start: o, End: next < sorted.Count ? sorted[next] : jobTableAt);
            })
            .ToList();
        var info = ReadInfo(file, out var described);
        var (tables, tableNames) = ReadTableIndex(file);

        // Every job in the table, in table order, with its description; a job the info section
        // does not describe has none.
        var jobs = jobNames
            .Select(n => described.TryGetValue(n, out var d) ? d with { Name = n } : new SgbdJob(n, [], [], []))
            .ToList();
        return new SgbdFile(data, info, jobs, ranges, tables, tableNames);
    }

    private static (List<string> Names, List<int> CodeOffsets, int JobTableAt) ReadJobNames(Reader file)
    {
        var at = file.Offset(0x88, "job table");
        var count = file.PlainInt(at, "job count");
        if (count < 0 || count > MaxJobs || (long)at + 4 + (long)count * JobEntry > file.Length)
        {
            throw new SgbdFormatException($"job count {count} does not fit the file");
        }

        var names = new List<string>(count);
        var offsets = new List<int>(count);
        for (var i = 0; i < count; i++)
        {
            var name = file.Name(at + 4 + i * JobEntry);
            if (!PlainName(name))
            {
                throw new SgbdFormatException($"job table entry {i} is not a job name");
            }

            names.Add(name);
            var offset = file.XorInt(at + 4 + i * JobEntry + NameField, "job code offset");
            if (offset < PlainHeader || offset >= at)
            {
                throw new SgbdFormatException($"job table entry {i} is not a job");
            }

            offsets.Add(offset);
        }

        return (names, offsets, at);
    }

    private static List<KeyValuePair<string, string>> ReadInfo(Reader file, out Dictionary<string, SgbdJob> described)
    {
        if (file.HeaderInt(0x90) < 0)
        {
            // No info section (EdiabasNet.ReadDescriptions does the same): no lines, and every
            // job is undescribed.
            described = new Dictionary<string, SgbdJob>(StringComparer.OrdinalIgnoreCase);
            return [];
        }

        var at = file.Offset(0x90, "info section");
        var length = file.PlainInt(at, "info length");
        if (length < 0 || (long)at + 4 + length > file.Length)
        {
            throw new SgbdFormatException($"info length {length} does not fit the file");
        }

        var text = file.Text(at + 4, length);
        var head = new List<KeyValuePair<string, string>>();
        var jobs = new Dictionary<string, SgbdJob>(StringComparer.OrdinalIgnoreCase);
        described = jobs;
        string? job = null;
        List<string> comment = [];
        List<(string Name, string? Type, List<string> Comment)>? current = null;
        List<(string Name, string? Type, List<string> Comment)> argRows = [];
        List<(string Name, string? Type, List<string> Comment)> resultRows = [];

        static List<SgbdParameter> Freeze(List<(string Name, string? Type, List<string> Comment)> rows) =>
            rows.Select(r => new SgbdParameter(r.Name, r.Type, r.Comment)).ToList();

        void Close()
        {
            // The first description of a name wins, as a repeated job name would in EDIABAS.
            if (job is not null && !jobs.ContainsKey(job))
            {
                jobs[job] = new SgbdJob(job, comment, Freeze(argRows), Freeze(resultRows));
            }
        }

        foreach (var raw in text.Split('\n'))
        {
            var line = raw.TrimEnd('\r', '\0');
            var colon = line.IndexOf(':');
            if (colon <= 0)
            {
                continue;
            }

            var key = line[..colon];
            var value = line[(colon + 1)..];
            if (key == "JOBNAME")
            {
                Close();
                job = value.Trim();
                comment = [];
                argRows = [];
                resultRows = [];
                current = null;
                continue;
            }

            if (job is null)
            {
                head.Add(new(key, value));
                continue;
            }

            switch (key)
            {
                case "JOBCOMMENT":
                    AddLine(comment, value);
                    break;
                case "ARG":
                    current = argRows;
                    current.Add((value, null, []));
                    break;
                case "RESULT":
                    current = resultRows;
                    current.Add((value, null, []));
                    break;
                case "ARGTYPE" or "RESULTTYPE" when current is { Count: > 0 } && ReferenceEquals(current, key == "ARGTYPE" ? argRows : resultRows):
                    current[^1] = current[^1] with { Type = value };
                    break;
                case "ARGCOMMENT" or "RESULTCOMMENT" when current is { Count: > 0 } && ReferenceEquals(current, key == "ARGCOMMENT" ? argRows : resultRows):
                    AddLine(current[^1].Comment, value);
                    break;
            }
        }

        Close();
        return head;
    }

    /// <summary>What EDIABAS takes as a job name; anything else means the offsets are wrong.</summary>
    private static bool PlainName(string s) =>
        s.Length is > 0 and <= NameField && s.All(c => c is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or (>= '0' and <= '9') or '_');

    private static void AddLine(List<string> lines, string value)
    {
        if (value.Length > 0)
        {
            lines.Add(value);
        }
    }

    private static (Dictionary<string, (int, int, int)>, List<string>) ReadTableIndex(Reader file)
    {
        var at = file.Offset(0x84, "table index");
        var count = file.XorInt(at, "table count");
        if (count < 0 || count > MaxTables || (long)at + 4 + (long)count * TableEntry > file.Length)
        {
            throw new SgbdFormatException($"table count {count} does not fit the file");
        }

        var index = new Dictionary<string, (int, int, int)>(StringComparer.OrdinalIgnoreCase);
        var names = new List<string>(count);
        for (var i = 0; i < count; i++)
        {
            var e = at + 4 + i * TableEntry;
            var name = file.Name(e);
            var offset = file.XorInt(e + NameField, "table offset");
            var columns = file.XorInt(e + NameField + 8, "table columns");
            var rows = file.XorInt(e + NameField + 12, "table rows");
            if (name.Length == 0 || offset < PlainHeader || offset >= file.Length || columns < 0 || rows < 0 || columns > MaxCells || rows > MaxCells || (long)columns * (rows + 1L) > MaxCells)
            {
                throw new SgbdFormatException($"table index entry {i} is not a table");
            }

            if (index.TryAdd(name, (offset, columns, rows)))
            {
                names.Add(name);
            }
        }

        return (index, names);
    }

    private byte Plain(int i) => (byte)(i < PlainHeader ? _data[i] : _data[i] ^ Xor);

    private string Text(int at, int length) => new Reader(_data).Text(at, length);

    /// <summary>Bounds-checked reads of the file, decoding the XOR as it goes.</summary>
    private readonly struct Reader(byte[] data)
    {
        public int Length => data.Length;

        public int HeaderInt(int headerField) => BitConverter.ToInt32(data, headerField);

        public int Offset(int headerField, string what)
        {
            var v = HeaderInt(headerField);
            if (v < PlainHeader || v + 4L > data.Length)
            {
                throw new SgbdFormatException($"the {what} offset {v} is outside the file");
            }

            return v;
        }

        public int PlainInt(int at, string what)
        {
            if (at < 0 || at + 4L > data.Length)
            {
                throw new SgbdFormatException($"the {what} is outside the file");
            }

            return BitConverter.ToInt32(data, at);
        }

        public int XorInt(int at, string what)
        {
            if (at < PlainHeader || at + 4L > data.Length)
            {
                throw new SgbdFormatException($"the {what} is outside the file");
            }

            return (data[at] ^ Xor) | ((data[at + 1] ^ Xor) << 8) | ((data[at + 2] ^ Xor) << 16) | ((data[at + 3] ^ Xor) << 24);
        }

        public string Name(int at)
        {
            var bytes = Decode(at, NameField);
            var nul = Array.IndexOf(bytes, (byte)0);
            return Win1252.Encoding.GetString(bytes, 0, nul < 0 ? bytes.Length : nul);
        }

        public string Text(int at, int length) => Win1252.Encoding.GetString(Decode(at, length));

        public byte[] Bytes(int at, int length) => Decode(at, length);

        private byte[] Decode(int at, int length)
        {
            if (at < PlainHeader || length < 0 || (long)at + length > data.Length)
            {
                throw new SgbdFormatException("a field runs past the end of the file");
            }

            var bytes = new byte[length];
            for (var i = 0; i < length; i++)
            {
                bytes[i] = (byte)(data[at + i] ^ Xor);
            }

            return bytes;
        }
    }
}
