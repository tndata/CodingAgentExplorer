using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using CodingAgentExplorer.Hubs;
using CodingAgentExplorer.Models;
using CodingAgentExplorer.Services;
using Microsoft.AspNetCore.SignalR;
using Yarp.ReverseProxy.Transforms;
using Yarp.ReverseProxy.Transforms.Builder;

namespace CodingAgentExplorer.Proxy;

public class CaptureTransformProvider : ITransformProvider
{
    internal const string CancelledByClient = "Cancelled by client";

    public void ValidateRoute(TransformRouteValidationContext context) { }
    public void ValidateCluster(TransformClusterValidationContext context) { }

    public void Apply(TransformBuilderContext context)
    {
        // Strip Accept-Encoding so Anthropic always returns uncompressed responses.
        // YARP's HttpClient has auto-decompression disabled (standard for proxies), so
        // compressed responses would reach Claude Code's Bun runtime as raw bytes.
        // Bun has a known zlib decompression bug (github.com/anthropics/claude-code/issues/18302)
        // that causes "Decompression error: ZlibError" in this scenario.
        context.AddRequestHeaderRemove("Accept-Encoding");

        context.AddRequestTransform(requestContext
            => CaptureRequestAsync(requestContext.HttpContext));

        context.AddResponseTransform(CaptureResponseAsync);
    }

    private static async ValueTask CaptureRequestAsync(HttpContext httpContext)
    {
        var request = httpContext.Request;

        // Enable buffering so we can read the body. Keep the buffer in memory: by default ASP.NET Core
        // moves bodies over 30 KB to a temporary file, and prompts should not touch the disk.
        // Kestrel's request size limit (30 MB by default) still applies.
        request.EnableBuffering(bufferThreshold: int.MaxValue);

        string? body = null;
        if (request.ContentLength > 0 || request.Headers.ContentType.Count > 0)
        {
            request.Body.Position = 0;
            using var reader = new StreamReader(request.Body, Encoding.UTF8, leaveOpen: true);
            body = await reader.ReadToEndAsync();
            request.Body.Position = 0;
        }

        var proxiedRequest = new ProxiedRequest
        {
            Method = request.Method,
            Path = request.Path + request.QueryString,
            RequestBody = body
        };

        RememberCredential(httpContext);
        CopyHeadersWithRedaction(request.Headers, proxiedRequest.RequestHeaders);

        // Parse request body for metadata
        if (!string.IsNullOrEmpty(body))
        {
            try
            {
                var parsed = JsonSerializer.Deserialize<ClaudeRequestBody>(body);
                if (parsed != null)
                {
                    proxiedRequest.Model = parsed.Model;
                    proxiedRequest.IsStreaming = parsed.Stream ?? false;
                    proxiedRequest.MaxTokens = parsed.MaxTokens;
                }
            }
            catch
            {
                // Not a JSON body we care about
            }
        }

        httpContext.Items["ProxiedRequest"] = proxiedRequest;
        httpContext.Items["Stopwatch"] = Stopwatch.StartNew();
    }

    // Before the captured copy is redacted: keep the credential of an API request (port 8888 only, never
    // the MCP proxy's tokens) in memory for the Models page's "Load model overview" button. Only the fact
    // that one is held is sent to the pages.
    internal static void RememberCredential(HttpContext httpContext)
    {
        if (httpContext.Connection.LocalPort != 8888)
            return;

        var credentials = httpContext.RequestServices.GetRequiredService<ForwardedCredentials>();
        if (!credentials.Remember(httpContext.Request.Headers))
            return;

        var hubContext = httpContext.RequestServices.GetRequiredService<IHubContext<DashboardHub>>();
        _ = hubContext.Clients.All.SendAsync(DashboardHub.CredentialStateMessage, DashboardHub.CredentialState(true));
    }

    internal const string Redacted = "[REDACTED]";

    // Headers that carry credentials. Only the captured copy shown in the dashboard is redacted;
    // the request and the response that pass through the proxy are not changed.
    private static readonly HashSet<string> RedactedHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "x-api-key", "Authorization", "Proxy-Authorization", "Cookie", "Set-Cookie"
    };

    internal static bool IsRedactedHeader(string name) => RedactedHeaders.Contains(name);

    internal static void CopyHeadersWithRedaction(
        IHeaderDictionary source, Dictionary<string, string> target)
    {
        foreach (var header in source)
            target[header.Key] = IsRedactedHeader(header.Key) ? Redacted : header.Value.ToString();
    }

    internal static void CopyHeadersWithRedaction(
        IEnumerable<KeyValuePair<string, IEnumerable<string>>> source, Dictionary<string, string> target)
    {
        foreach (var header in source)
            target[header.Key] = IsRedactedHeader(header.Key) ? Redacted : string.Join(", ", header.Value);
    }

    private static async ValueTask CaptureResponseAsync(ResponseTransformContext responseContext)
    {
        var httpContext = responseContext.HttpContext;

        if (httpContext.Items["ProxiedRequest"] is not ProxiedRequest proxiedRequest)
            return;
        if (httpContext.Items["Stopwatch"] is not Stopwatch stopwatch)
            return;

        bool isMcp = httpContext.Connection.LocalPort == 9999;
        var hubContext = httpContext.RequestServices.GetRequiredService<IHubContext<DashboardHub>>();

        var proxyResponse = responseContext.ProxyResponse;
        if (proxyResponse == null)
        {
            stopwatch.Stop();
            proxiedRequest.DurationMs = stopwatch.Elapsed.TotalMilliseconds;
            proxiedRequest.StatusCode = responseContext.HttpContext.Response.StatusCode;
            StoreAndNotify(httpContext, proxiedRequest, isMcp, hubContext);
            return;
        }

        proxiedRequest.StatusCode = (int)proxyResponse.StatusCode;

        CopyHeadersWithRedaction(proxyResponse.Headers, proxiedRequest.ResponseHeaders);
        CopyHeadersWithRedaction(proxyResponse.Content.Headers, proxiedRequest.ResponseHeaders);

        var contentType = proxyResponse.Content.Headers.ContentType?.MediaType ?? "";
        var isEventStream = contentType.Contains("text/event-stream");

        if (isEventStream)
        {
            responseContext.SuppressResponseBody = true;
            await HandleSseStreamingAsync(httpContext, proxyResponse, proxiedRequest, stopwatch, isMcp);
        }
        else
        {
            await HandleNonStreamingResponseAsync(proxyResponse, proxiedRequest, stopwatch, isMcp);
        }

        StoreAndNotify(httpContext, proxiedRequest, isMcp, hubContext);
    }

    private static void StoreAndNotify(HttpContext httpContext, ProxiedRequest proxiedRequest,
        bool isMcp, IHubContext<DashboardHub> hubContext)
    {
        if (isMcp)
        {
            // Ignore SSE keep-alive polling: GET / with no body (204 No Content)
            if (proxiedRequest.Method == "GET"
                && proxiedRequest.Path == "/"
                && string.IsNullOrEmpty(proxiedRequest.RequestBody))
                return;

            var mcpStore = httpContext.RequestServices.GetRequiredService<McpRequestStore>();
            mcpStore.Add(proxiedRequest);
            // fire-and-forget, we're in a sync context here
            _ = hubContext.Clients.All.SendAsync("NewMcpRequest", proxiedRequest);
        }
        else
        {
            var store = httpContext.RequestServices.GetRequiredService<RequestStore>();
            store.Add(proxiedRequest);
            _ = hubContext.Clients.All.SendAsync("NewRequest", proxiedRequest);

            // A successful GET /v1/models also updates the model list, kept apart from the buffer.
            var modelSpecs = httpContext.RequestServices.GetRequiredService<ModelSpecsStore>();
            if (modelSpecs.TryUpdate(proxiedRequest))
                _ = hubContext.Clients.All.SendAsync(DashboardHub.ModelSpecsMessage, modelSpecs.Current);
        }
    }

    private static async Task HandleSseStreamingAsync(
        HttpContext httpContext, HttpResponseMessage proxyResponse,
        ProxiedRequest proxiedRequest, Stopwatch stopwatch, bool isMcp = false)
    {
        var logger = httpContext.RequestServices
            .GetRequiredService<ILoggerFactory>()
            .CreateLogger<CaptureTransformProvider>();

        var clientResponse = httpContext.Response;
        clientResponse.ContentType = "text/event-stream";
        clientResponse.Headers.CacheControl = "no-cache";
        clientResponse.Headers.Connection = "keep-alive";

        WarnOnUnexpectedContentEncoding(proxyResponse, proxiedRequest, logger);

        // Copy other response headers to client
        CopyHeaders(proxyResponse.Headers, clientResponse.Headers);
        CopyHeaders(proxyResponse.Content.Headers, clientResponse.Headers);

        var upstreamStream = await proxyResponse.Content.ReadAsStreamAsync();
        using var streamReader = new StreamReader(upstreamStream, Encoding.UTF8);
        var clientWriter = clientResponse.Body;

        string? currentEventType = null;
        bool firstTokenSeen = false;

        try
        {
            string? line;
            while ((line = await streamReader.ReadLineAsync()) != null)
            {
                // Write line to client immediately
                var bytes = Encoding.UTF8.GetBytes(line + "\n");
                await clientWriter.WriteAsync(bytes);
                await clientWriter.FlushAsync();

                ProcessSseLine(line, proxiedRequest, stopwatch, isMcp,
                    ref currentEventType, ref firstTokenSeen);
            }
        }
        catch (Exception) when (httpContext.RequestAborted.IsCancellationRequested)
        {
            // The client went away mid-stream (for example Esc in Claude Code). Not a stream fault.
            logger.LogInformation("SSE stream for {Path} cancelled by the client", proxiedRequest.Path);
            proxiedRequest.Error = CancelledByClient;
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "SSE stream error for {Path}", proxiedRequest.Path);
            proxiedRequest.Error = $"SSE stream error: {ex.GetType().Name}: {ex.Message}";
        }

        stopwatch.Stop();
        proxiedRequest.DurationMs = stopwatch.Elapsed.TotalMilliseconds;
    }

    // Log any unexpected Content-Encoding (should be empty after stripping Accept-Encoding).
    // "identity" means no encoding, and some servers (Microsoft Learn MCP) send it explicitly.
    private static void WarnOnUnexpectedContentEncoding(
        HttpResponseMessage proxyResponse, ProxiedRequest proxiedRequest, ILogger logger)
    {
        var contentEncoding = proxyResponse.Content.Headers.ContentEncoding.FirstOrDefault();
        if (string.IsNullOrEmpty(contentEncoding)
            || contentEncoding.Equals("identity", StringComparison.OrdinalIgnoreCase))
            return;

        logger.LogWarning(
            "SSE response has Content-Encoding: {Encoding}, forwarding may be corrupted. " +
            "Ensure Accept-Encoding is stripped from outgoing requests.",
            contentEncoding);
        proxiedRequest.Error = $"Unexpected Content-Encoding on SSE stream: {contentEncoding}";
    }

    // Copies upstream headers the client response does not already have, skipping hop-by-hop headers.
    private static void CopyHeaders(
        IEnumerable<KeyValuePair<string, IEnumerable<string>>> source, IHeaderDictionary target)
    {
        foreach (var header in source)
        {
            if (target.ContainsKey(header.Key) || IsHopByHopHeader(header.Key))
                continue;

            target[header.Key] = header.Value.ToArray();
        }
    }

    // Parses one SSE line: "event:" sets the event type, "data:" records an event,
    // and a blank line ends the event.
    internal static void ProcessSseLine(
        string line, ProxiedRequest proxiedRequest, Stopwatch stopwatch, bool isMcp,
        ref string? currentEventType, ref bool firstTokenSeen)
    {
        if (TryReadSseField(line, "event", out var eventType))
        {
            currentEventType = eventType;
        }
        else if (TryReadSseField(line, "data", out var data))
        {
            proxiedRequest.SseEvents.Add(new SseEvent
            {
                EventType = currentEventType,
                Data = data
            });

            if (!isMcp)
                ParseSseEventData(proxiedRequest, currentEventType, data,
                    stopwatch, ref firstTokenSeen);
        }
        else if (line == "")
        {
            currentEventType = null;
        }
    }

    // Reads an SSE field line such as "data: {...}". The SSE spec allows "data:{...}" too:
    // the value starts after the colon, and one space after it, if present, is removed.
    internal static bool TryReadSseField(string line, string field, out string value)
    {
        value = "";
        if (line.Length <= field.Length
            || line[field.Length] != ':'
            || !line.StartsWith(field, StringComparison.Ordinal))
            return false;

        value = line[(field.Length + 1)..];
        if (value.StartsWith(' '))
            value = value[1..];
        return true;
    }

    internal static bool IsHopByHopHeader(string headerName)
    {
        return headerName.Equals("Connection", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Proxy-Connection", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Keep-Alive", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Proxy-Authenticate", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Proxy-Authorization", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("TE", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Trailer", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Upgrade", StringComparison.OrdinalIgnoreCase)
            || headerName.Equals("Content-Length", StringComparison.OrdinalIgnoreCase);
    }

    private static async Task HandleNonStreamingResponseAsync(
        HttpResponseMessage proxyResponse, ProxiedRequest proxiedRequest, Stopwatch stopwatch,
        bool isMcp = false)
    {
        await proxyResponse.Content.LoadIntoBufferAsync();
        var body = await ReadResponseBodyAsync(proxyResponse);
        proxiedRequest.ResponseBody = body;

        stopwatch.Stop();
        proxiedRequest.DurationMs = stopwatch.Elapsed.TotalMilliseconds;

        if (!isMcp)
            ParseNonStreamingResponse(proxiedRequest, body);
    }

    internal static void ParseSseEventData(ProxiedRequest request, string? eventType,
        string data, Stopwatch stopwatch, ref bool firstTokenSeen)
    {
        if (data == "[DONE]") return;

        try
        {
            using var doc = JsonDocument.Parse(data);
            var root = doc.RootElement;

            switch (eventType)
            {
                case "message_start":
                    ParseMessageStart(request, root);
                    break;

                case "content_block_delta":
                    if (!firstTokenSeen)
                    {
                        firstTokenSeen = true;
                        request.TimeToFirstTokenMs = stopwatch.Elapsed.TotalMilliseconds;
                    }
                    break;

                case "message_delta":
                    ParseMessageDelta(request, root);
                    break;

                case "error":
                    ParseStreamError(request, root);
                    break;
            }
        }
        catch
        {
            // Ignore parse errors in SSE data
        }
    }

    private static void ParseMessageStart(ProxiedRequest request, JsonElement root)
    {
        if (!root.TryGetProperty("message", out var message))
            return;

        if (message.TryGetProperty("id", out var id))
            request.MessageId = id.GetString();

        if (!message.TryGetProperty("usage", out var usage))
            return;

        if (usage.TryGetProperty("input_tokens", out var inputTokens))
            request.InputTokens = inputTokens.GetInt32();
        if (usage.TryGetProperty("cache_creation_input_tokens", out var cacheCreate))
            request.CacheCreationInputTokens = cacheCreate.GetInt32();
        if (usage.TryGetProperty("cache_read_input_tokens", out var cacheRead))
            request.CacheReadInputTokens = cacheRead.GetInt32();
    }

    private static void ParseMessageDelta(ProxiedRequest request, JsonElement root)
    {
        if (root.TryGetProperty("delta", out var delta)
            && delta.TryGetProperty("stop_reason", out var stopReason))
        {
            request.StopReason = stopReason.GetString();
        }

        // The usage in message_delta is cumulative, and the last one wins. Input and cache
        // numbers can change after message_start (for example with server tools such as web search).
        if (!root.TryGetProperty("usage", out var deltaUsage))
            return;

        if (deltaUsage.TryGetProperty("output_tokens", out var outputTokens) && outputTokens.ValueKind == JsonValueKind.Number)
            request.OutputTokens = outputTokens.GetInt32();
        if (deltaUsage.TryGetProperty("input_tokens", out var inputTokens) && inputTokens.ValueKind == JsonValueKind.Number)
            request.InputTokens = inputTokens.GetInt32();
        if (deltaUsage.TryGetProperty("cache_creation_input_tokens", out var cacheCreate) && cacheCreate.ValueKind == JsonValueKind.Number)
            request.CacheCreationInputTokens = cacheCreate.GetInt32();
        if (deltaUsage.TryGetProperty("cache_read_input_tokens", out var cacheRead) && cacheRead.ValueKind == JsonValueKind.Number)
            request.CacheReadInputTokens = cacheRead.GetInt32();
    }

    private static void ParseStreamError(ProxiedRequest request, JsonElement root)
    {
        // An error event can arrive on a stream that already returned HTTP 200.
        if (!root.TryGetProperty("error", out var error))
            return;

        var type = error.TryGetProperty("type", out var t) ? t.GetString() : null;
        var message = error.TryGetProperty("message", out var m) ? m.GetString() : null;
        request.Error = $"Stream error event: {type ?? "unknown"}{(message is null ? "" : $": {message}")}";
    }

    private static async Task<string> ReadResponseBodyAsync(HttpResponseMessage response)
    {
        var contentEncoding = response.Content.Headers.ContentEncoding.FirstOrDefault();
        var rawBytes = await response.Content.ReadAsByteArrayAsync();

        Stream decodedStream = contentEncoding?.ToLowerInvariant() switch
        {
            "gzip" => new GZipStream(new MemoryStream(rawBytes), CompressionMode.Decompress),
            "br" => new BrotliStream(new MemoryStream(rawBytes), CompressionMode.Decompress),
            "deflate" => new DeflateStream(new MemoryStream(rawBytes), CompressionMode.Decompress),
            _ => new MemoryStream(rawBytes)
        };

        using var reader = new StreamReader(decodedStream, Encoding.UTF8);
        return await reader.ReadToEndAsync();
    }

    internal static void ParseNonStreamingResponse(ProxiedRequest request, string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;

            if (root.TryGetProperty("id", out var id))
                request.MessageId = id.GetString();

            if (root.TryGetProperty("stop_reason", out var stopReason))
                request.StopReason = stopReason.GetString();

            if (root.TryGetProperty("usage", out var usage))
            {
                if (usage.TryGetProperty("input_tokens", out var inputTokens))
                    request.InputTokens = inputTokens.GetInt32();
                if (usage.TryGetProperty("output_tokens", out var outputTokens))
                    request.OutputTokens = outputTokens.GetInt32();
                if (usage.TryGetProperty("cache_creation_input_tokens", out var cacheCreate))
                    request.CacheCreationInputTokens = cacheCreate.GetInt32();
                if (usage.TryGetProperty("cache_read_input_tokens", out var cacheRead))
                    request.CacheReadInputTokens = cacheRead.GetInt32();
            }

            if (root.TryGetProperty("model", out var model))
                request.Model ??= model.GetString();
        }
        catch
        {
            // Not a JSON response we can parse
        }
    }
}
