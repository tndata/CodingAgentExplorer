using System.Text.Json;
using CodingAgentExplorer.Models;

namespace CodingAgentExplorer.Services;

/// <summary>
/// Keeps the latest successful <c>GET /v1/models</c> response (the first page only) in memory,
/// so the dashboard pages can look up model facts such as <c>max_input_tokens</c>.
/// Separate from <see cref="RequestStore"/>: Clear does not remove it, a restart does.
/// Holds only the public model list from the response body, never headers or credentials.
/// </summary>
public class ModelSpecsStore
{
    private readonly object _lock = new();
    private string? _rawJson;
    private JsonElement? _current;

    /// <summary>The stored response body as JSON (an object with a <c>data</c> array), or null.</summary>
    public JsonElement? Current
    {
        get { lock (_lock) return _current; }
    }

    /// <summary>
    /// Stores the response when the request is a successful first-page model list.
    /// Returns true when the stored copy changed, so the caller knows to notify the pages.
    /// </summary>
    public bool TryUpdate(ProxiedRequest request)
    {
        if (!IsFirstPageModelList(request))
            return false;

        var body = request.ResponseBody!;
        if (!TryParseModelList(body, out var root))
            return false;

        lock (_lock)
        {
            // Claude Desktop asks several times in a row; an identical copy is not a change.
            if (_rawJson == body)
                return false;
            _rawJson = body;
            _current = root;
            return true;
        }
    }

    /// <summary>True when the body is a JSON object with a <c>data</c> array (the shape of a model list).</summary>
    internal static bool TryParseModelList(string? body, out JsonElement root)
    {
        root = default;
        if (string.IsNullOrEmpty(body))
            return false;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !doc.RootElement.TryGetProperty("data", out var data)
                || data.ValueKind != JsonValueKind.Array)
                return false;
            root = doc.RootElement.Clone();
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    // GET .../v1/models with a 2xx status and a body, and no paging cursor (after_id or before_id),
    // so a later page never replaces the first one. /v1/models/{id} (one model) is not a list.
    internal static bool IsFirstPageModelList(ProxiedRequest request)
    {
        if (!string.Equals(request.Method, "GET", StringComparison.OrdinalIgnoreCase))
            return false;
        if (request.StatusCode is not (>= 200 and < 300))
            return false;
        if (string.IsNullOrEmpty(request.ResponseBody))
            return false;

        var path = request.Path ?? "";
        var queryStart = path.IndexOf('?');
        var pathOnly = (queryStart >= 0 ? path[..queryStart] : path).TrimEnd('/');
        var query = queryStart >= 0 ? path[(queryStart + 1)..] : "";

        if (!pathOnly.EndsWith("/v1/models", StringComparison.Ordinal))
            return false;

        foreach (var part in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var name = part.Split('=', 2)[0];
            if (name is "after_id" or "before_id")
                return false;
        }
        return true;
    }
}
