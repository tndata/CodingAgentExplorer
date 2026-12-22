using System.Net;
using System.Text;
using System.Text.Json;
using CodingAgentExplorer.Hubs;
using CodingAgentExplorer.Models;
using CodingAgentExplorer.Services;

namespace CodingAgentExplorer.Tests;

public class TokenLabTests
{
    // Shaped like GET /v1/models. "claude-sonnet-old" has no xhigh, a low output limit and no adaptive thinking.
    private const string ModelList = """
        {"data":[
          {"type":"model","id":"claude-fable-test","line":"fable","max_tokens":128000,
           "capabilities":{"effort":{"supported":true,"low":{"supported":true}},"thinking":{"supported":true,"types":{"adaptive":{"supported":true}}}}},
          {"type":"model","id":"claude-opus-test","line":"opus","max_tokens":128000,
           "capabilities":{"effort":{"supported":true,"high":{"supported":true},"low":{"supported":true},"max":{"supported":true},"medium":{"supported":true},"xhigh":{"supported":true}},
                           "thinking":{"supported":true,"types":{"adaptive":{"supported":true},"enabled":{"supported":false}}}}},
          {"type":"model","id":"claude-sonnet-old","line":"sonnet","max_tokens":8000,
           "capabilities":{"effort":{"supported":true,"high":{"supported":true},"low":{"supported":true},"xhigh":null,"max":{"supported":false}},
                           "thinking":{"supported":true,"types":{"adaptive":{"supported":false}}}}},
          {"type":"model","id":"claude-haiku-test","line":"haiku","max_tokens":64000,"capabilities":{"effort":{"supported":false}}},
          {"type":"model","id":"claude-haiku-new","line":"haiku","max_tokens":128000,
           "capabilities":{"effort":{"supported":true,"low":{"supported":true},"max":{"supported":true}},"thinking":{"supported":true,"types":{"adaptive":{"supported":true}}}}}
        ],"has_more":false}
        """;

    private const string UpstreamUrl = "https://upstream.test/gateway";

    private static (TokenLab Lab, ForwardedCredentials Credentials) Create(HttpMessageHandler upstream,
        bool held = true, bool models = true)
    {
        var creds = new ForwardedCredentials();
        if (held) creds.Remember(FakeSecrets.Headers(authorization: "Bearer " + FakeSecrets.BearerToken));
        var specs = new ModelSpecsStore();
        if (models)
            Assert.True(specs.TryUpdate(new ProxiedRequest { Method = "GET", Path = "/v1/models", StatusCode = 200, ResponseBody = ModelList }));
        return (new TokenLab(new ApiUpstreamConfig(UpstreamUrl, null), creds, specs, upstream), creds);
    }

    private static async Task<List<T>> All<T>(IAsyncEnumerable<T> source)
    {
        var list = new List<T>();
        await foreach (var item in source) list.Add(item);
        return list;
    }

    private static JsonElement BodyOf(FakeUpstream.Seen seen) => JsonDocument.Parse(seen.Body!).RootElement;

    private static string TextOf(JsonElement body) => body.GetProperty("messages")[0].GetProperty("content").GetString()!;

    private static HttpResponseMessage Json(HttpStatusCode status, string body) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private static HttpResponseMessage Sse(string body) =>
        new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "text/event-stream") };

    private static string AnswerStream(string text = "Hello", string stop = "end_turn", bool reportThinking = true) => """
        event: message_start
        data: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":25,"output_tokens":1}}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"secret thoughts"}}

        event: ping
        data: {"type":"ping"}

        event: content_block_delta
        data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"TEXT"}}

        event: content_block_delta
        data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":" world"}}

        event: message_delta
        data: {"type":"message_delta","delta":{"stop_reason":"STOP"},"usage":{"output_tokens":505DETAILS}}

        event: message_stop
        data: {"type":"message_stop"}


        """
        .Replace("TEXT", text).Replace("STOP", stop)
        .Replace("DETAILS", reportThinking ? ",\"output_tokens_details\":{\"thinking_tokens\":163}" : "");

    // ---------- Counting ----------

    // The fake adds 7 tokens of wrapper to every count and counts one token per character.
    private static HttpResponseMessage FakeCount(HttpRequestMessage request)
    {
        var body = JsonDocument.Parse(request.Content!.ReadAsStringAsync().Result).RootElement;
        return Json(HttpStatusCode.OK, "{\"input_tokens\":" + (TextOf(body).Length + 7) + "}");
    }

    [Fact]
    public async Task Count_asks_for_every_model_and_subtracts_the_message_wrapper()
    {
        var upstream = new FakeUpstream(FakeCount);
        var (lab, _) = Create(upstream);

        var rows = await All(lab.CountAsync("twelve chars", CancellationToken.None));

        Assert.Equal(["claude-fable-test", "claude-haiku-new", "claude-haiku-test", "claude-opus-test", "claude-sonnet-old"], rows.Select(r => r.Model).Order());
        Assert.All(rows, r => { Assert.Equal("row", r.Kind); Assert.Equal(12, r.Tokens); Assert.Null(r.Error); });

        Assert.Equal(10, upstream.Requests.Count);   // the text and the one-character probe, per model
        Assert.All(upstream.Requests, r =>
        {
            Assert.Equal("POST", r.Method);
            Assert.Equal(UpstreamUrl + "/v1/messages/count_tokens", r.Url);
            Assert.Equal(["Authorization", "anthropic-beta", "anthropic-version", "x-api-key"], r.Headers.Keys.Order(StringComparer.Ordinal));
            Assert.Equal(["messages", "model"], BodyOf(r).EnumerateObject().Select(p => p.Name).Order());
        });
    }

    [Fact]
    public async Task A_model_that_fails_gets_its_error_and_the_others_still_count()
    {
        var upstream = new FakeUpstream(request =>
            request.Content!.ReadAsStringAsync().Result.Contains("claude-opus-test")
                ? Json(HttpStatusCode.NotFound, $$$"""{"type":"error","error":{"type":"not_found_error","message":"no access with {{{FakeSecrets.ApiKey}}}"}}""")
                : FakeCount(request));
        var (lab, _) = Create(upstream);

        var rows = await All(lab.CountAsync("text", CancellationToken.None));

        var failed = Assert.Single(rows, r => r.Error is not null);
        Assert.Equal("claude-opus-test", failed.Model);
        Assert.Null(failed.Tokens);
        Assert.StartsWith("HTTP 404, not_found_error: no access", failed.Error);
        FakeSecrets.AssertNoSecret(failed.Error!);
        Assert.Equal(4, rows.Count(r => r.Tokens == 4));
    }

    [Fact]
    public async Task A_network_failure_or_an_odd_answer_is_an_error_in_the_row()
    {
        var (down, _) = Create(new FakeUpstream(_ => throw new HttpRequestException("Connection refused")));
        Assert.All(await All(down.CountAsync("text", CancellationToken.None)), r => Assert.Contains("Connection refused", r.Error));

        var (odd, _) = Create(FakeUpstream.Json(HttpStatusCode.OK, "<html>"));
        Assert.All(await All(odd.CountAsync("text", CancellationToken.None)), r => Assert.Equal("The answer was not a token count.", r.Error));
    }

    [Fact]
    public async Task A_redirect_is_an_error()
    {
        var upstream = new FakeUpstream(_ => new HttpResponseMessage(HttpStatusCode.Found) { Headers = { Location = new Uri("https://elsewhere.test/") } });
        var (lab, _) = Create(upstream);

        Assert.All(await All(lab.CountAsync("text", CancellationToken.None)), r => Assert.Equal("HTTP 302", r.Error));
        Assert.All(upstream.Requests, r => Assert.StartsWith(UpstreamUrl, r.Url));
    }

    [Fact]
    public async Task A_page_that_leaves_during_a_count_frees_the_tool_for_the_next_count()
    {
        var (lab, _) = Create(new FakeUpstream(FakeCount));

        await foreach (var _ in lab.CountAsync("text", CancellationToken.None)) break;

        Assert.Equal(5, (await All(lab.CountAsync("text", CancellationToken.None))).Count(r => r.Kind == "row"));
    }

    // ---------- Nothing is sent ----------

    [Theory]
    [InlineData(false, true, "text", TokenLab.NoCredential)]
    [InlineData(true, false, "text", TokenLab.NoModels)]
    [InlineData(true, true, " \n", "The text box is empty.")]
    [InlineData(true, true, null, "The text box is empty.")]
    public async Task Without_a_credential_a_model_list_or_a_text_nothing_is_sent(bool held, bool models, string? text, string reason)
    {
        var upstream = new FakeUpstream(FakeCount);
        var (lab, _) = Create(upstream, held, models);

        var count = Assert.Single(await All(lab.CountAsync(text, CancellationToken.None)));
        var run = Assert.Single(await All(lab.RunEffortAsync("claude-opus-test", text, CancellationToken.None)));

        Assert.Equal(("refused", reason), (count.Kind, count.Error));
        Assert.Equal(("refused", reason), (run.Kind, run.Error));
        Assert.Empty(upstream.Requests);
    }

    [Fact]
    public async Task A_text_over_the_limit_is_refused()
    {
        var upstream = new FakeUpstream(FakeCount);
        var (lab, _) = Create(upstream);

        var refused = Assert.Single(await All(lab.CountAsync(new string('x', TokenLab.MaxTextLength + 1), CancellationToken.None)));

        Assert.Contains("200,000", refused.Error);
        Assert.Empty(upstream.Requests);
    }

    [Theory]
    [InlineData("not-in-the-list")]
    [InlineData("claude-fable-test")]
    [InlineData("claude-haiku-test")]
    [InlineData(null)]
    public async Task Effort_runs_only_on_a_listed_sonnet_opus_or_haiku_model_with_levels(string? model)
    {
        var upstream = new FakeUpstream(_ => Sse(AnswerStream()));
        var (lab, _) = Create(upstream);

        var refused = Assert.Single(await All(lab.RunEffortAsync(model, "prompt", CancellationToken.None)));

        Assert.Equal("refused", refused.Kind);
        Assert.Empty(upstream.Requests);
    }

    // ---------- Effort levels ----------

    [Fact]
    public async Task A_haiku_model_with_effort_levels_can_run()
    {
        var upstream = new FakeUpstream(_ => Sse(AnswerStream()));
        var (lab, _) = Create(upstream);

        await All(lab.RunEffortAsync("claude-haiku-new", "prompt", CancellationToken.None));

        Assert.Equal(["low", "max"], upstream.Requests.Select(r => BodyOf(r).GetProperty("output_config").GetProperty("effort").GetString()));
    }

    [Fact]
    public async Task Effort_sends_the_prompt_once_per_level_lowest_first()
    {
        var upstream = new FakeUpstream(_ => Sse(AnswerStream()));
        var (lab, _) = Create(upstream);

        var events = await All(lab.RunEffortAsync("claude-opus-test", "prompt", CancellationToken.None));

        string[] levels = ["low", "medium", "high", "xhigh", "max"];
        Assert.Equal(levels.SelectMany(l => new[] { ("started", l), ("done", l) }), events.Select(e => (e.Kind, e.Level!)));
        Assert.Equal(levels, upstream.Requests.Select(r => BodyOf(r).GetProperty("output_config").GetProperty("effort").GetString()));
        Assert.All(upstream.Requests, r =>
        {
            Assert.Equal(UpstreamUrl + "/v1/messages", r.Url);
            var body = BodyOf(r);
            Assert.Equal("claude-opus-test", body.GetProperty("model").GetString());
            Assert.Equal(TokenLab.MaxOutputTokens, body.GetProperty("max_tokens").GetInt32());
            Assert.True(body.GetProperty("stream").GetBoolean());
            Assert.Equal("adaptive", body.GetProperty("thinking").GetProperty("type").GetString());
            Assert.Equal("prompt", TextOf(body));
        });
    }

    [Fact]
    public async Task Effort_reports_tokens_time_and_the_answer_without_the_thinking_text()
    {
        var (lab, _) = Create(new FakeUpstream(_ => Sse(AnswerStream())));

        var done = (await All(lab.RunEffortAsync("claude-opus-test", "prompt", CancellationToken.None))).First(e => e.Kind == "done");

        Assert.Null(done.Error);
        Assert.Equal(505, done.OutputTokens);
        Assert.Equal(163, done.ThinkingTokens);
        Assert.Equal("end_turn", done.StopReason);
        Assert.Equal("Hello world", done.Text);
        Assert.True(done.DurationMs >= 0);
    }

    [Fact]
    public async Task Missing_thinking_tokens_are_unknown_not_zero()
    {
        var (lab, _) = Create(new FakeUpstream(_ => Sse(AnswerStream(stop: "max_tokens", reportThinking: false))));

        var done = (await All(lab.RunEffortAsync("claude-opus-test", "prompt", CancellationToken.None))).First(e => e.Kind == "done");

        Assert.Null(done.ThinkingTokens);
        Assert.Equal("max_tokens", done.StopReason);
    }

    [Fact]
    public async Task An_older_model_gets_only_its_own_levels_its_lower_limit_and_no_adaptive_thinking()
    {
        var upstream = new FakeUpstream(_ => Sse(AnswerStream()));
        var (lab, _) = Create(upstream);

        await All(lab.RunEffortAsync("claude-sonnet-old", "prompt", CancellationToken.None));

        Assert.Equal(["low", "high"], upstream.Requests.Select(r => BodyOf(r).GetProperty("output_config").GetProperty("effort").GetString()));
        Assert.All(upstream.Requests, r =>
        {
            Assert.Equal(8000, BodyOf(r).GetProperty("max_tokens").GetInt32());
            Assert.False(BodyOf(r).TryGetProperty("thinking", out _));
        });
    }

    [Fact]
    public async Task A_failed_level_shows_why_and_the_next_level_still_runs()
    {
        var answers = new Queue<HttpResponseMessage>([
            Json(HttpStatusCode.BadRequest, """{"type":"error","error":{"type":"invalid_request_error","message":"no such level"}}"""),
            Sse($$$"""
                event: content_block_delta
                data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Half"}}

                event: error
                data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded {{{FakeSecrets.ApiKey}}}"}}


                """),
            Sse("event: ping\ndata: {\"type\":\"ping\"}\n\n"),
            Json(HttpStatusCode.OK, "{\"not\":\"a stream\"}"),
            Sse(AnswerStream(text: "key " + FakeSecrets.BearerToken)),
        ]);
        var (lab, _) = Create(new FakeUpstream(_ => answers.Dequeue()));

        var done = (await All(lab.RunEffortAsync("claude-opus-test", "prompt", CancellationToken.None))).Where(e => e.Kind == "done").ToArray();

        Assert.Equal("HTTP 400, invalid_request_error: no such level", done[0].Error);
        Assert.StartsWith("overloaded_error: Overloaded", done[1].Error);
        Assert.Equal("Half", done[1].Text);
        Assert.Equal("The answer ended before it was complete.", done[2].Error);
        Assert.Equal("The answer ended before it was complete.", done[3].Error);
        Assert.Null(done[4].Error);
        FakeSecrets.AssertNoSecret(JsonSerializer.Serialize(done));
    }

    /// <summary>An upstream that never answers; it shows whether the outbound request is really cancelled.</summary>
    private sealed class HangingUpstream : HttpMessageHandler
    {
        public int Requests;
        public readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Cancelled = new(TaskCreationOptions.RunContinuationsAsynchronously);

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Interlocked.Increment(ref Requests);
            Started.TrySetResult();
            try
            {
                await Task.Delay(Timeout.Infinite, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                Cancelled.TrySetResult();
                throw;
            }
            throw new InvalidOperationException("never reached");
        }
    }

    [Fact]
    public async Task Stop_cancels_the_running_request_and_sends_no_more_levels()
    {
        var upstream = new HangingUpstream();
        var (lab, _) = Create(upstream);
        using var stop = new CancellationTokenSource();

        var run = All(lab.RunEffortAsync("claude-opus-test", "prompt", stop.Token));
        await upstream.Started.Task.WaitAsync(TimeSpan.FromSeconds(10));

        var second = Assert.Single(await All(lab.RunEffortAsync("claude-opus-test", "prompt", CancellationToken.None)));
        Assert.Equal("A run is already going.", second.Error);

        await stop.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => run);
        await upstream.Cancelled.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(1, upstream.Requests);
    }

    // The lab has no way to reach the request buffer: it is not given the store or the hub.
    [Fact]
    public void The_lab_cannot_add_to_the_capture()
    {
        var types = typeof(TokenLab)
            .GetConstructors(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)
            .SelectMany(c => c.GetParameters()).Select(p => p.ParameterType).ToArray();

        Assert.DoesNotContain(typeof(RequestStore), types);
        Assert.DoesNotContain(typeof(Microsoft.AspNetCore.SignalR.IHubContext<DashboardHub>), types);
    }
}
