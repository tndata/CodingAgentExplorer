using System.Diagnostics;
using System.Text.Json;
using CodingAgentExplorer.Hubs;
using CodingAgentExplorer.Models;
using CodingAgentExplorer.Proxy;
using Microsoft.AspNetCore.SignalR;

namespace CodingAgentExplorer.Services;

/// <summary>The outcome of one "Load model overview" click, sent back to the Models page.</summary>
public sealed record ModelListLoadResult(bool Ok, int? Status, string? Reason, int? ModelCount);

/// <summary>
/// The "Load model overview" button on the Models page: makes ONE <c>GET /v1/models?limit=1000</c> to the
/// configured API upstream with the credential held in <see cref="ForwardedCredentials"/>.
/// Only three header values are sent (the credential, <c>anthropic-version</c>, <c>anthropic-beta</c>),
/// all copied from the most recent forwarded request. The URL path, query and headers are fixed here;
/// nothing is taken from the browser. The result goes into <see cref="ModelSpecsStore"/> and, like any
/// captured request, into the request buffer with the credential redacted.
/// </summary>
internal sealed class ModelListLoader
{
    internal const string ModelListPath = "/v1/models?limit=1000";
    private const int MaxReasonLength = 300;
    private const int MinSecretLength = 8;

    private readonly ApiUpstreamConfig _upstream;
    private readonly ForwardedCredentials _credentials;
    private readonly RequestStore _store;
    private readonly ModelSpecsStore _modelSpecs;
    private readonly IHubContext<DashboardHub> _hub;
    private readonly HttpClient _client;
    private readonly SemaphoreSlim _oneAtATime = new(1, 1);

    public ModelListLoader(ApiUpstreamConfig upstream, ForwardedCredentials credentials, RequestStore store,
        ModelSpecsStore modelSpecs, IHubContext<DashboardHub> hub)
        : this(upstream, credentials, store, modelSpecs, hub, CreateHandler())
    {
    }

    internal ModelListLoader(ApiUpstreamConfig upstream, ForwardedCredentials credentials, RequestStore store,
        ModelSpecsStore modelSpecs, IHubContext<DashboardHub> hub, HttpMessageHandler handler)
    {
        _upstream = upstream;
        _credentials = credentials;
        _store = store;
        _modelSpecs = modelSpecs;
        _hub = hub;
        _client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(30), MaxResponseContentBufferSize = 16 * 1024 * 1024 };
    }

    // Like the proxy itself (YARP): no redirects (a redirect could carry x-api-key to another host),
    // no cookies, no system proxy, no automatic decompression.
    internal static SocketsHttpHandler CreateHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseProxy = false,
        AutomaticDecompression = System.Net.DecompressionMethods.None,
        PooledConnectionLifetime = TimeSpan.FromMinutes(5),
    };

    public async Task<ModelListLoadResult> LoadAsync()
    {
        var held = _credentials.Current;
        if (held is null)
            return new(false, null, "No credential yet. First send a prompt from Claude through the proxy.", null);

        if (!await _oneAtATime.WaitAsync(0))
            return new(false, null, "The model list is already being loaded.", null);

        try
        {
            return await LoadWithAsync(held);
        }
        finally
        {
            _oneAtATime.Release();
        }
    }

    private async Task<ModelListLoadResult> LoadWithAsync(ForwardedCredentials.Snapshot held)
    {
        var url = _upstream.ActiveUrl + ModelListPath;
        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        if (held.ApiKey is not null)
            request.Headers.TryAddWithoutValidation(ForwardedCredentials.ApiKeyHeader, held.ApiKey);
        if (held.Authorization is not null)
            request.Headers.TryAddWithoutValidation(ForwardedCredentials.AuthorizationHeader, held.Authorization);
        if (held.Version is not null)
            request.Headers.TryAddWithoutValidation(ForwardedCredentials.VersionHeader, held.Version);
        if (held.Beta is not null)
            request.Headers.TryAddWithoutValidation(ForwardedCredentials.BetaHeader, held.Beta);

        var captured = new ProxiedRequest { Method = "GET", Path = ModelListPath };
        CaptureTransformProvider.CopyHeadersWithRedaction(request.Headers, captured.RequestHeaders);

        var stopwatch = Stopwatch.StartNew();
        ModelListLoadResult result;
        try
        {
            using var response = await _client.SendAsync(request);
            var body = await response.Content.ReadAsStringAsync();
            stopwatch.Stop();

            captured.StatusCode = (int)response.StatusCode;
            CaptureTransformProvider.CopyHeadersWithRedaction(response.Headers, captured.ResponseHeaders);
            CaptureTransformProvider.CopyHeadersWithRedaction(response.Content.Headers, captured.ResponseHeaders);
            captured.ResponseBody = Scrub(body, held);

            result = Evaluate(captured.StatusCode.Value, captured.ResponseBody);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or InvalidOperationException)
        {
            stopwatch.Stop();
            var reason = ex is TaskCanceledException
                ? "The upstream did not answer within 30 seconds."
                : $"Could not reach the upstream: {ex.Message}";
            reason = Shorten(Scrub(reason, held));
            captured.Error = reason;
            result = new(false, null, reason, null);
        }

        captured.DurationMs = stopwatch.Elapsed.TotalMilliseconds;

        _store.Add(captured);
        await _hub.Clients.All.SendAsync("NewRequest", captured);
        if (result.Ok && _modelSpecs.TryUpdate(captured))
            await _hub.Clients.All.SendAsync(DashboardHub.ModelSpecsMessage, _modelSpecs.Current);

        return result;
    }

    // A 2xx with a model list is success. Anything else is a failure with a short reason,
    // taken from Anthropic's error shape ({"error":{"type":..,"message":..}}) when present.
    internal static ModelListLoadResult Evaluate(int status, string? body)
    {
        if (status is >= 200 and < 300)
        {
            if (ModelSpecsStore.TryParseModelList(body, out var root))
                return new(true, status, null, root.GetProperty("data").GetArrayLength());
            return new(false, status, "The answer was not a model list.", null);
        }

        return new(false, status, Shorten(ErrorReason(body) ?? $"HTTP {status}"), null);
    }

    private static string? ErrorReason(string? body)
    {
        if (string.IsNullOrWhiteSpace(body))
            return null;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("error", out var error)
                && error.ValueKind == JsonValueKind.Object)
            {
                var type = error.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
                var message = error.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() : null;
                if (type is not null || message is not null)
                    return string.Join(": ", new[] { type, message }.Where(s => !string.IsNullOrEmpty(s)));
            }
        }
        catch (JsonException)
        {
            // Not JSON: no reason beyond the status code
        }
        return null;
    }

    // Defence in depth: an upstream should never echo the credential, but if one does,
    // it must not reach the buffer or the page.
    internal static string Scrub(string text, ForwardedCredentials.Snapshot held)
    {
        foreach (var secret in held.Secrets())
        {
            if (secret.Length >= MinSecretLength)
                text = text.Replace(secret, CaptureTransformProvider.Redacted, StringComparison.Ordinal);
        }
        return text;
    }

    private static string Shorten(string text)
    {
        text = text.Replace("\r", " ").Replace("\n", " ").Trim();
        return text.Length <= MaxReasonLength ? text : text[..MaxReasonLength] + "...";
    }
}
