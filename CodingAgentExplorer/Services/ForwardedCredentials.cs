namespace CodingAgentExplorer.Services;

/// <summary>
/// Holds, in memory only, the credential and the Anthropic version headers from the most recent request
/// forwarded on the API proxy port (8888), so the Models page can ask for the model list ("Load model overview")
/// and the Token lab page can send its test requests with the current session's credentials.
/// The values are copied before the captured copy is redacted, and they never go into the request buffer,
/// a log or a SignalR message: the only public fact is <see cref="IsHeld"/>. Clear does not remove them;
/// they are forgotten when the proxy stops. Nothing is written to disk.
/// </summary>
public sealed class ForwardedCredentials
{
    internal const string ApiKeyHeader = "x-api-key";
    internal const string AuthorizationHeader = "Authorization";
    internal const string VersionHeader = "anthropic-version";
    internal const string BetaHeader = "anthropic-beta";

    private readonly object _lock = new();
    private Snapshot? _latest;

    /// <summary>True once a forwarded request has carried a credential. Never the credential itself.</summary>
    public bool IsHeld
    {
        get { lock (_lock) return _latest is not null; }
    }

    /// <summary>
    /// Remembers the credential (<c>x-api-key</c> and/or <c>Authorization</c>), <c>anthropic-version</c> and
    /// <c>anthropic-beta</c> from a forwarded API request. A request without a credential changes nothing,
    /// so the most recent credential is kept. All values are taken from the same request.
    /// Returns true when <see cref="IsHeld"/> changed (false to true), so the caller can tell the pages.
    /// </summary>
    public bool Remember(IHeaderDictionary headers)
    {
        var apiKey = Value(headers, ApiKeyHeader);
        var authorization = Value(headers, AuthorizationHeader);
        if (apiKey is null && authorization is null)
            return false;

        var snapshot = new Snapshot(apiKey, authorization, Value(headers, VersionHeader), Value(headers, BetaHeader));
        lock (_lock)
        {
            var changed = _latest is null;
            _latest = snapshot;
            return changed;
        }
    }

    /// <summary>The held values for the app's own outbound calls, or null when nothing is held.</summary>
    internal Snapshot? Current
    {
        get { lock (_lock) return _latest; }
    }

    private static string? Value(IHeaderDictionary headers, string name)
    {
        var value = headers[name].ToString();
        return string.IsNullOrWhiteSpace(value) ? null : value;
    }

    /// <summary>
    /// The held header values. <see cref="ToString"/> is overridden so the values never end up in a log
    /// or an exception message by accident.
    /// </summary>
    internal sealed record Snapshot(string? ApiKey, string? Authorization, string? Version, string? Beta)
    {
        public override string ToString() => "[credential held in memory, not shown]";

        /// <summary>Adds the held headers, and only those, to one of the app's own requests to the API upstream.</summary>
        internal void AddTo(System.Net.Http.Headers.HttpRequestHeaders headers)
        {
            if (ApiKey is not null) headers.TryAddWithoutValidation(ApiKeyHeader, ApiKey);
            if (Authorization is not null) headers.TryAddWithoutValidation(AuthorizationHeader, Authorization);
            if (Version is not null) headers.TryAddWithoutValidation(VersionHeader, Version);
            if (Beta is not null) headers.TryAddWithoutValidation(BetaHeader, Beta);
        }

        /// <summary>The secret parts to scrub from anything shown: the key, the full header and a bearer token.</summary>
        internal IEnumerable<string> Secrets()
        {
            if (ApiKey is not null) yield return ApiKey;
            if (Authorization is not null)
            {
                yield return Authorization;
                var space = Authorization.IndexOf(' ');
                if (space > 0 && space < Authorization.Length - 1)
                    yield return Authorization[(space + 1)..].Trim();
            }
        }
    }
}
