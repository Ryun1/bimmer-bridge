namespace EdiabasAgent.Core;

// The error details and the outcome type the handlers share (docs/api.md). Property order here
// is the JSON property order.

// ---- error details ----

public sealed record ParameterDetails(string Parameter);

public sealed record ReasonDetails(string Reason);

/// <summary>A failure with its HTTP status, for handlers to write as an error body.</summary>
public sealed record ApiFailure(int Status, ErrorDetail Error)
{
    public static ApiFailure Of(string code, string message, object? details = null) =>
        new(ApiErrors.Status(code), new ErrorDetail(code, message, details));
}

/// <summary>Either a value or a failure.</summary>
public sealed class Outcome<T>
    where T : class
{
    private Outcome(T? value, ApiFailure? failure)
    {
        Value = value;
        Failure = failure;
    }

    public T? Value { get; }
    public ApiFailure? Failure { get; }
    public bool Ok => Failure is null;

    public static implicit operator Outcome<T>(T value) => new(value, null);

    public static implicit operator Outcome<T>(ApiFailure failure) => new(null, failure);
}
