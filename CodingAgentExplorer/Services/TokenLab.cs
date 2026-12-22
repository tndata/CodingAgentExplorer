using System.Diagnostics;
using System.Globalization;
using System.Net.Http.Headers;
using System.Net.ServerSentEvents;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace CodingAgentExplorer.Services;

/// <summary>
/// One message to the Token lab page during a count. Kind "refused": nothing was sent, see Error.
/// Kind "row": the result for one model, either Tokens (message wrapper subtracted) or Error.
/// </summary>
internal sealed record TokenCountEvent(string Kind, string? Model = null, int? Tokens = null, string? Error = null);

/// <summary>
/// One message to the Token lab page during an effort run. Kind "refused": nothing was sent, see Error.
/// Kind "started": the request for Level is on its way. Kind "done": its result (Error is set when it failed;
/// Text and the token counts are then whatever arrived before the failure).
/// ThinkingTokens is null when the API did not report it; OutputTokens includes the thinking.
/// </summary>
internal sealed record EffortEvent(string Kind, string? Level = null, string? Error = null, int? OutputTokens = null,
    int? ThinkingTokens = null, double? DurationMs = null, string? StopReason = null, string? Text = null);

/// <summary>
/// The two tools on the Token lab page: "Characters per token" (POST /v1/messages/count_tokens for every model
/// in the stored model list, free) and "Effort levels" (POST /v1/messages once per effort level, billed).
/// The requests go straight to the configured API upstream with the credential held in
/// <see cref="ForwardedCredentials"/>, with the same rules as <see cref="ModelListLoader"/>: fixed paths, only the
/// held headers, no redirects, cookies or system proxy, and everything shown is scrubbed of the credential.
/// They never go through the proxy and are never added to <see cref="RequestStore"/>, so they do not show up in the
/// capture or in a session's cost. The browser supplies only the text and a model id, and the id must be in the
/// stored model list; the effort levels and limits are decided here.
/// </summary>
internal sealed class TokenLab
{
    internal const string CountPath = "/v1/messages/count_tokens";
    internal const string MessagesPath = "/v1/messages";

    // The limit for thinking and answer together, per effort level. Shown on the page (token-lab-model.js has
    // the same number, and scripts/test-token-lab.mjs checks that they agree). A model with a lower limit gets its own.
    internal const int MaxOutputTokens = 32_000;

    // Far above any sensible prompt here, and well inside the hub's message size limit (Program.cs).
    internal const int MaxTextLength = 200_000;

    internal const string NoCredential = "No credential yet. First send a prompt from Claude through the proxy.";
    internal const string NoModels = "No model list yet. Load it first.";

    private const string WrapperProbe = "a";
    private const int ParallelCounts = 4;
    private static readonly TimeSpan CountTimeout = TimeSpan.FromSeconds(30);
    private static readonly TimeSpan LevelTimeout = TimeSpan.FromMinutes(15);
    private static readonly string[] EffortOrder = ["low", "medium", "high", "xhigh", "max"];

    private readonly ApiUpstreamConfig _upstream;
    private readonly ForwardedCredentials _credentials;
    private readonly ModelSpecsStore _modelSpecs;
    private readonly HttpClient _client;
    private readonly SemaphoreSlim _oneCount = new(1, 1);
    private readonly SemaphoreSlim _oneRun = new(1, 1);

    public TokenLab(ApiUpstreamConfig upstream, ForwardedCredentials credentials, ModelSpecsStore modelSpecs)
        : this(upstream, credentials, modelSpecs, ModelListLoader.CreateHandler())
    {
    }

    internal TokenLab(ApiUpstreamConfig upstream, ForwardedCredentials credentials, ModelSpecsStore modelSpecs,
        HttpMessageHandler handler)
    {
        _upstream = upstream;
        _credentials = credentials;
        _modelSpecs = modelSpecs;
        // Each call has its own time limit below: a long answer may stream for minutes.
        _client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
    }

    // ---------- Characters per token ----------

    /// <summary>Counts the text for every model in the stored list; one "row" per model, in the order they finish.</summary>
    public async IAsyncEnumerable<TokenCountEvent> CountAsync(string? text, [EnumeratorCancellation] CancellationToken ct)
    {
        var held = _credentials.Current;
        var models = Models();
        var refusal = Refusal(held, models, text);
        if (refusal is not null)
        {
            yield return new("refused", Error: refusal);
            yield break;
        }
        if (!await _oneCount.WaitAsync(0, ct))
        {
            yield return new("refused", Error: "A count is already running.");
            yield break;
        }

        try
        {
            using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var gate = new SemaphoreSlim(ParallelCounts, ParallelCounts);
            var rows = models.Select(m => CountOneAsync(m.Id, text!, held!, gate, stop.Token)).ToArray();
            try
            {
                await foreach (var row in Task.WhenEach(rows).WithCancellation(ct))
                    yield return await row;
            }
            finally
            {
                // The page went away: do not leave requests running
                await stop.CancelAsync();
                await ((Task)Task.WhenAll(rows)).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            }
        }
        finally
        {
            _oneCount.Release();
        }
    }

    // Every count includes a few tokens for the message around the text. The same call with a one-character
    // message (taken as one token) gives the size of that wrapper, which is subtracted.
    private async Task<TokenCountEvent> CountOneAsync(string model, string text, ForwardedCredentials.Snapshot held,
        SemaphoreSlim gate, CancellationToken ct)
    {
        await gate.WaitAsync(ct);
        try
        {
            var (probe, probeError) = await SendCountAsync(model, WrapperProbe, held, ct);
            if (probe is null)
                return new("row", model, Error: probeError);
            var (count, countError) = await SendCountAsync(model, text, held, ct);
            if (count is null)
                return new("row", model, Error: countError);
            return new("row", model, Tokens: Math.Max(0, count.Value - (probe.Value - 1)));
        }
        finally
        {
            gate.Release();
        }
    }

    private async Task<(int? Tokens, string? Error)> SendCountAsync(string model, string text,
        ForwardedCredentials.Snapshot held, CancellationToken ct)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(CountTimeout);
        try
        {
            using var request = Post(CountPath, held, new Dictionary<string, object>
            {
                ["model"] = model,
                ["messages"] = UserMessage(text),
            });
            using var response = await _client.SendAsync(request, limit.Token);
            var body = await response.Content.ReadAsStringAsync(limit.Token);
            if (!response.IsSuccessStatusCode)
                return (null, HttpError((int)response.StatusCode, body, held));
            return InputTokensOf(body) is { } tokens ? (tokens, null) : (null, "The answer was not a token count.");
        }
        catch (Exception ex) when (IsSendFailure(ex, ct))
        {
            return (null, SendError(ex, held, "30 seconds"));
        }
    }

    private static int? InputTokensOf(string body)
    {
        try
        {
            using var doc = JsonDocument.Parse(body);
            return IntOf(doc.RootElement, "input_tokens");
        }
        catch (JsonException)
        {
            return null;
        }
    }

    // ---------- Effort levels ----------

    /// <summary>
    /// Sends the prompt once per effort level the model supports, one level at a time from the lowest, so that
    /// cancelling (Stop, or closing the page) also saves the levels that have not started.
    /// </summary>
    public async IAsyncEnumerable<EffortEvent> RunEffortAsync(string? modelId, string? prompt,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var held = _credentials.Current;
        var models = Models();
        var refusal = Refusal(held, models, prompt);
        var model = models.FirstOrDefault(m => m.Id == modelId);
        if (refusal is null && (model is null || model.Line is not ("sonnet" or "opus" or "haiku") || model.EffortLevels.Count == 0))
            refusal = "Choose a Sonnet, Opus or Haiku model with effort levels.";
        if (refusal is not null)
        {
            yield return new("refused", Error: refusal);
            yield break;
        }
        if (!await _oneRun.WaitAsync(0, ct))
        {
            yield return new("refused", Error: "A run is already going.");
            yield break;
        }

        try
        {
            foreach (var level in model!.EffortLevels)
            {
                ct.ThrowIfCancellationRequested();
                yield return new("started", level);
                yield return await RunLevelAsync(model, level, prompt!, held!, ct);
            }
        }
        finally
        {
            _oneRun.Release();
        }
    }

    private async Task<EffortEvent> RunLevelAsync(LabModel model, string level, string prompt,
        ForwardedCredentials.Snapshot held, CancellationToken ct)
    {
        var body = new Dictionary<string, object>
        {
            ["model"] = model.Id,
            ["max_tokens"] = Math.Min(MaxOutputTokens, model.MaxTokens ?? MaxOutputTokens),
            ["stream"] = true,
            ["output_config"] = new { effort = level },
            ["messages"] = UserMessage(prompt),
        };
        // Newer models think by default. Older ones (such as Opus 4.8) think only when asked to.
        if (model.AdaptiveThinking)
            body["thinking"] = new { type = "adaptive" };

        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(LevelTimeout);

        var answer = new Answer();
        string? error;
        var stopwatch = Stopwatch.StartNew();
        try
        {
            using var request = Post(MessagesPath, held, body);
            using var response = await _client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, limit.Token);
            if (response.IsSuccessStatusCode)
            {
                await using var stream = await response.Content.ReadAsStreamAsync(limit.Token);
                error = await ReadAnswerAsync(stream, answer, limit.Token);
                if (error is not null)
                    error = ModelListLoader.Shorten(ModelListLoader.Scrub(error, held));
            }
            else
            {
                error = HttpError((int)response.StatusCode, await response.Content.ReadAsStringAsync(limit.Token), held);
            }
        }
        catch (Exception ex) when (IsSendFailure(ex, ct))
        {
            error = SendError(ex, held, "15 minutes");
        }
        stopwatch.Stop();

        return new("done", level, error, answer.OutputTokens, answer.ThinkingTokens, stopwatch.Elapsed.TotalMilliseconds,
            answer.StopReason, ModelListLoader.Scrub(answer.Text.ToString(), held));
    }

    private sealed class Answer
    {
        public StringBuilder Text { get; } = new();
        public int? OutputTokens { get; set; }
        public int? ThinkingTokens { get; set; }
        public string? StopReason { get; set; }
    }

    // Reads the SSE stream into the answer. Returns null when it ended properly (message_stop), otherwise the reason.
    private static async Task<string?> ReadAnswerAsync(Stream stream, Answer answer, CancellationToken ct)
    {
        await foreach (var item in SseParser.Create(stream).EnumerateAsync(ct))
        {
            if (item.EventType == "error")
                return ModelListLoader.ErrorReason(item.Data) ?? "The API reported an error.";
            if (item.EventType == "message_stop")
                return null;
            if (item.EventType is not ("content_block_delta" or "message_delta"))
                continue;

            using var doc = JsonDocument.Parse(item.Data);
            var root = doc.RootElement;
            var delta = ObjectOf(root, "delta");
            if (item.EventType == "content_block_delta")
            {
                if (StringOf(delta, "type") == "text_delta")
                    answer.Text.Append(StringOf(delta, "text"));
                continue;
            }

            // message_delta: the final usage. The counts are cumulative, so the last one wins.
            answer.StopReason = StringOf(delta, "stop_reason") ?? answer.StopReason;
            var usage = ObjectOf(root, "usage");
            answer.OutputTokens = IntOf(usage, "output_tokens") ?? answer.OutputTokens;
            answer.ThinkingTokens = IntOf(ObjectOf(usage, "output_tokens_details"), "thinking_tokens") ?? answer.ThinkingTokens;
        }
        return "The answer ended before it was complete.";
    }

    // ---------- Shared ----------

    private static string? Refusal(ForwardedCredentials.Snapshot? held, List<LabModel> models, string? text)
    {
        if (held is null) return NoCredential;
        if (models.Count == 0) return NoModels;
        if (string.IsNullOrWhiteSpace(text)) return "The text box is empty.";
        if (text.Length > MaxTextLength) return string.Create(CultureInfo.InvariantCulture, $"The text is too long (the limit is {MaxTextLength:N0} characters).");
        return null;
    }

    private HttpRequestMessage Post(string path, ForwardedCredentials.Snapshot held, Dictionary<string, object> body)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, _upstream.ActiveUrl + path)
        {
            Content = new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(body)),
        };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        held.AddTo(request.Headers);
        return request;
    }

    private static object[] UserMessage(string text) => [new { role = "user", content = text }];

    private static string HttpError(int status, string body, ForwardedCredentials.Snapshot held)
    {
        var reason = ModelListLoader.ErrorReason(body);
        return ModelListLoader.Shorten(ModelListLoader.Scrub(reason is null ? $"HTTP {status}" : $"HTTP {status}, {reason}", held));
    }

    // Everything that can go wrong with one request, except that the page cancelled it.
    private static bool IsSendFailure(Exception ex, CancellationToken page) =>
        ex is HttpRequestException or IOException or JsonException or InvalidOperationException
        || (ex is OperationCanceledException && !page.IsCancellationRequested);

    private static string SendError(Exception ex, ForwardedCredentials.Snapshot held, string limit) =>
        ModelListLoader.Shorten(ModelListLoader.Scrub(ex switch
        {
            OperationCanceledException => $"No complete answer within {limit}.",
            JsonException => "The answer could not be read.",
            _ => $"The request failed: {ex.Message}",
        }, held));

    private sealed record LabModel(string Id, string? Line, int? MaxTokens, List<string> EffortLevels, bool AdaptiveThinking);

    private List<LabModel> Models()
    {
        if (_modelSpecs.Current is not { } specs)
            return [];
        var models = new List<LabModel>();
        foreach (var m in specs.GetProperty("data").EnumerateArray())
        {
            if (StringOf(m, "id") is not { Length: > 0 } id)
                continue;
            var capabilities = ObjectOf(m, "capabilities");
            var effort = ObjectOf(capabilities, "effort");
            var types = ObjectOf(ObjectOf(capabilities, "thinking"), "types");
            models.Add(new(id, StringOf(m, "line"), IntOf(m, "max_tokens"),
                [.. EffortOrder.Where(level => IsSupported(effort, level))], IsSupported(types, "adaptive")));
        }
        return models;
    }

    private static bool IsSupported(JsonElement? parent, string name) =>
        ObjectOf(parent, name) is { } entry
        && entry.TryGetProperty("supported", out var supported) && supported.ValueKind == JsonValueKind.True;

    private static JsonElement? ObjectOf(JsonElement? parent, string name) =>
        parent is { ValueKind: JsonValueKind.Object } p && p.TryGetProperty(name, out var value)
        && value.ValueKind == JsonValueKind.Object ? value : null;

    private static string? StringOf(JsonElement? parent, string name) =>
        parent is { ValueKind: JsonValueKind.Object } p && p.TryGetProperty(name, out var value)
        && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static int? IntOf(JsonElement? parent, string name) =>
        parent is { ValueKind: JsonValueKind.Object } p && p.TryGetProperty(name, out var value)
        && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) ? number : null;
}
