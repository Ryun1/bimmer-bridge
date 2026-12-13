namespace EdiabasAgent.Core;

/// <summary>Validated query parameters: each allowed key at most once, values as given.</summary>
public sealed record QueryValues(IReadOnlyDictionary<string, string> Values)
{
    public string? Get(string key) => Values.TryGetValue(key, out var v) ? v : null;
}

/// <summary>
/// Strict parsing of query strings. Anything unexpected is <c>bad_request</c>: an unknown key, a
/// key given more than once, a nonce of the wrong shape.
/// </summary>
public static class RequestParsing
{
    public const int NonceLength = 32;

    /// <summary>
    /// Checks a query string given as key → every value supplied for it. Keys are
    /// case-sensitive and each may appear once.
    /// </summary>
    public static Outcome<QueryValues> ParseQuery(IEnumerable<KeyValuePair<string, IReadOnlyList<string?>>> query, params string[] allowed)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, vals) in query)
        {
            if (Array.IndexOf(allowed, key) < 0)
            {
                return Bad(key, $"Unknown query parameter '{Printable(key)}'.");
            }

            if (vals.Count != 1 || vals[0] is null)
            {
                return Bad(key, $"Query parameter '{key}' must be given exactly once.");
            }

            values[key] = vals[0]!;
        }

        return new QueryValues(values);
    }

    /// <summary><c>nonce</c> for <c>GET /hello</c>: required, exactly 32 characters of <c>[0-9a-f]</c>.</summary>
    public static ApiFailure? CheckNonce(string? nonce) =>
        nonce is { Length: NonceLength } && nonce.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f')
            ? null
            : Bad("nonce", $"nonce is required and must be exactly {NonceLength} lowercase hex characters.");

    public static ApiFailure Bad(string parameter, string message) =>
        ApiFailure.Of(ApiErrors.BadRequest, message, new ParameterDetails(parameter));

    private static string Printable(string s) =>
        new(s.Take(64).Select(c => c is >= ' ' and <= '~' ? c : '?').ToArray());
}
