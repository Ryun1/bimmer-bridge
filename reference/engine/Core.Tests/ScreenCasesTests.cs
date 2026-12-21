using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using EdiabasAgent.Core;

namespace EdiabasAgent.Tests;

/// <summary>
/// policy/cases/screen-cases.json is what the agent's description screen, description hash and
/// approvals list give for hand-written inputs, judged with the repo's own policy.json. The Zig
/// engine (ediabasd/src/screen.zig) runs the same file. The inputs and notes are written by
/// hand; every other field is computed here. With BIMMER_WRITE_FIXTURES=1 the test fills in the
/// computed fields and rewrites the file instead of comparing it.
/// </summary>
public class ScreenCasesTests
{
    private const string Comment =
        "Shared fixture, judged with policy/policy.json. Inputs and notes are written by hand: screen.description, hashes.description, approvals.reviewedJobs and each lookup's ecu and job. " +
        "The other fields are what the agent gives: CommentScreen.Screen (passed, matched in the policy's term order), CommentScreen.DescriptionHash (hash), and ApprovalList (pinned, ignored, entries, hash = EntriesHash, " +
        "and each lookup's pinned hashes, sorted, empty when the job is not pinned). Checked by reference/engine/Core.Tests/ScreenCasesTests.cs (BIMMER_WRITE_FIXTURES=1 fills them in) and ediabasd/src/screen.zig.";

    [Fact]
    public void Fixture_is_what_the_agent_gives()
    {
        var path = Path.Combine(JobPolicyTests.PolicyDir(), "cases", "screen-cases.json");
        var before = File.ReadAllText(path);
        var root = JsonNode.Parse(before)!;
        Assert.True(root["screen"]!.AsArray().Count >= 24);
        var text = Build(root);

        if (Environment.GetEnvironmentVariable("BIMMER_WRITE_FIXTURES") == "1")
        {
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return;
        }

        Assert.Equal(text, before);
    }

    private static string Build(JsonNode root)
    {
        var screen = new CommentScreen(JobPolicy.Embedded.ScreenTerms, JobPolicy.Embedded.ScreenIgnore, []);
        var sb = new StringBuilder();
        sb.Append("{\n");
        sb.Append("  \"comment\": ").Append(Q(Comment)).Append(",\n");

        sb.Append("  \"screen\": [\n");
        var cases = root["screen"]!.AsArray();
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i]!;
            var description = c["description"]?.GetValue<string>();
            var r = screen.Screen(description);
            sb.Append("    {\"description\": ").Append(description is null ? "null" : Q(description))
                .Append(", \"passed\": ").Append(Bool(r.Passed))
                .Append(", \"matched\": ").Append(List(r.Matched));
            Note(sb, c);
            sb.Append(i < cases.Count - 1 ? "},\n" : "}\n");
        }

        sb.Append("  ],\n");

        sb.Append("  \"hashes\": [\n");
        cases = root["hashes"]!.AsArray();
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i]!;
            var description = c["description"]!.GetValue<string>();
            sb.Append("    {\"description\": ").Append(Q(description))
                .Append(", \"hash\": ").Append(Q(CommentScreen.DescriptionHash(description)));
            Note(sb, c);
            sb.Append(i < cases.Count - 1 ? "},\n" : "}\n");
        }

        sb.Append("  ],\n");

        sb.Append("  \"approvals\": [\n");
        cases = root["approvals"]!.AsArray();
        for (var i = 0; i < cases.Count; i++)
        {
            var c = cases[i]!;
            var reviewed = c["reviewedJobs"]!.AsArray().Select(n => n!.GetValue<string>()).ToList();
            var list = new ApprovalList(reviewed);
            var counts = list.Counts;
            sb.Append("    {\n");
            sb.Append("      \"reviewedJobs\": ").Append(List(reviewed)).Append(",\n");
            sb.Append("      \"pinned\": ").Append(counts.Pinned.ToString(CultureInfo.InvariantCulture))
                .Append(", \"ignored\": ").Append(counts.Ignored.ToString(CultureInfo.InvariantCulture))
                .Append(", \"entries\": ").Append(List(counts.Entries))
                .Append(", \"hash\": ").Append(Q(counts.Hash)).Append(",\n");
            sb.Append("      \"lookups\": [");
            var lookups = c["lookups"]!.AsArray();
            for (var j = 0; j < lookups.Count; j++)
            {
                var l = lookups[j]!;
                var ecu = l["ecu"]!.GetValue<string>();
                var job = l["job"]!.GetValue<string>();
                var hashes = list.Lookup(ecu, job).Hashes.Order(StringComparer.Ordinal).ToList();
                sb.Append(j == 0 ? "\n" : ",\n")
                    .Append("        {\"ecu\": ").Append(Q(ecu))
                    .Append(", \"job\": ").Append(Q(job))
                    .Append(", \"hashes\": ").Append(List(hashes)).Append('}');
            }

            sb.Append(lookups.Count > 0 ? "\n      ]" : "]");
            if (c["note"] is { } note)
            {
                sb.Append(",\n      \"note\": ").Append(Q(note.GetValue<string>()));
            }

            sb.Append(i < cases.Count - 1 ? "\n    },\n" : "\n    }\n");
        }

        sb.Append("  ]\n}\n");
        return sb.ToString();
    }

    private static void Note(StringBuilder sb, JsonNode c)
    {
        if (c["note"] is { } note)
        {
            sb.Append(", \"note\": ").Append(Q(note.GetValue<string>()));
        }
    }

    private static string List(IEnumerable<string> items) => "[" + string.Join(", ", items.Select(Q)) + "]";

    private static string Bool(bool v) => v ? "true" : "false";

    /// <summary>A JSON string. Letters such as ö stay as written; control characters and any
    /// white space other than the plain space are escaped, so the file shows them.</summary>
    private static string Q(string s)
    {
        var sb = new StringBuilder("\"");
        foreach (var c in s)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (char.IsControl(c) || char.IsSurrogate(c) || (char.IsWhiteSpace(c) && c != ' '))
                    {
                        sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(c);
                    }

                    break;
            }
        }

        return sb.Append('"').ToString();
    }
}
