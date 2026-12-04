using Microsoft.Extensions.Primitives;

namespace CodingAgentExplorer.Services;

public class McpProxyConfig
{
    private volatile string? _destinationUrl;
    private CancellationTokenSource _cts = new();
    private readonly object _lock = new();

    public string? DestinationUrl => _destinationUrl;

    public IChangeToken GetChangeToken() => new CancellationChangeToken(_cts.Token);

    /// <summary>
    /// Sets or clears (null or empty) the MCP destination. The URL gets the same check as the API upstream:
    /// absolute http or https, no user name or password, no query or fragment (the proxy forwards only
    /// scheme, host and path, so anything else would be dropped without a word). Returns false with an error
    /// message when the URL is not valid; the destination is then left unchanged.
    /// </summary>
    public bool TrySetDestination(string? url, out string? error)
    {
        string? normalized = null;
        if (!string.IsNullOrWhiteSpace(url) && !ApiUpstreamConfig.TryNormalize(url, out normalized, out error))
            return false;

        lock (_lock)
        {
            _destinationUrl = normalized;
            var old = _cts;
            _cts = new CancellationTokenSource();
            old.Cancel(); // signals YARP to call GetConfig() again
        }

        error = null;
        return true;
    }

    // Split e.g. "https://gitmcp.io/tndata/CloudDebugger"
    // into host "https://gitmcp.io" and pathPrefix "/tndata/CloudDebugger"
    public (string host, string pathPrefix)? ParseDestination()
    {
        if (_destinationUrl is null) return null;
        if (!Uri.TryCreate(_destinationUrl, UriKind.Absolute, out var uri)) return null;
        var host = $"{uri.Scheme}://{uri.Authority}";
        var pathPrefix = uri.AbsolutePath.TrimEnd('/');
        return (host, pathPrefix);
    }
}
