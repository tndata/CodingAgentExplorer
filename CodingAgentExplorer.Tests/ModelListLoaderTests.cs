using System.Net;
using System.Text;
using System.Text.Json;
using CodingAgentExplorer.Hubs;
using CodingAgentExplorer.Models;
using CodingAgentExplorer.Proxy;
using CodingAgentExplorer.Services;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.DependencyInjection;

namespace CodingAgentExplorer.Tests;

// Fake values only. None of these is a real key or token.
internal static class FakeSecrets
{
    internal const string ApiKey = "test-secret-api-key-not-real-0001";
    internal const string BearerToken = "test-secret-oauth-token-not-real-0002";
    internal const string Version = "2023-06-01";
    internal const string Beta = "oauth-2025-04-20,claude-code-20250219";

    internal static HeaderDictionary Headers(string? apiKey = ApiKey, string? authorization = null,
        string? version = Version, string? beta = Beta)
    {
        var h = new HeaderDictionary { ["Content-Type"] = "application/json", ["User-Agent"] = "test-agent" };
        if (apiKey is not null) h["x-api-key"] = apiKey;
        if (authorization is not null) h["Authorization"] = authorization;
        if (version is not null) h["anthropic-version"] = version;
        if (beta is not null) h["anthropic-beta"] = beta;
        return h;
    }

    internal static void AssertNoSecret(string text)
    {
        Assert.DoesNotContain(ApiKey, text);
        Assert.DoesNotContain(BearerToken, text);
        Assert.DoesNotContain("test-secret", text);
    }
}

public class ForwardedCredentialsTests
{
    [Fact]
    public void Starts_with_nothing_held()
    {
        var c = new ForwardedCredentials();
        Assert.False(c.IsHeld);
        Assert.Null(c.Current);
    }

    [Fact]
    public void Remembers_an_api_key_with_the_version_headers_and_reports_the_change_once()
    {
        var c = new ForwardedCredentials();

        Assert.True(c.Remember(FakeSecrets.Headers()));
        Assert.False(c.Remember(FakeSecrets.Headers()));   // still held: not a change

        Assert.True(c.IsHeld);
        var held = c.Current!;
        Assert.Equal(FakeSecrets.ApiKey, held.ApiKey);
        Assert.Null(held.Authorization);
        Assert.Equal(FakeSecrets.Version, held.Version);
        Assert.Equal(FakeSecrets.Beta, held.Beta);
    }

    [Fact]
    public void Remembers_a_bearer_token()
    {
        var c = new ForwardedCredentials();
        c.Remember(FakeSecrets.Headers(apiKey: null, authorization: "Bearer " + FakeSecrets.BearerToken));

        Assert.Null(c.Current!.ApiKey);
        Assert.Equal("Bearer " + FakeSecrets.BearerToken, c.Current.Authorization);
    }

    [Fact]
    public void A_request_without_a_credential_keeps_the_previous_one()
    {
        var c = new ForwardedCredentials();
        c.Remember(FakeSecrets.Headers());

        Assert.False(c.Remember(FakeSecrets.Headers(apiKey: null, version: "other", beta: null)));

        Assert.Equal(FakeSecrets.ApiKey, c.Current!.ApiKey);
        Assert.Equal(FakeSecrets.Version, c.Current.Version);
    }

    [Fact]
    public void All_values_come_from_the_most_recent_request_with_a_credential()
    {
        var c = new ForwardedCredentials();
        c.Remember(FakeSecrets.Headers());

        c.Remember(FakeSecrets.Headers(apiKey: "test-secret-second-key-0003", beta: null));

        Assert.Equal("test-secret-second-key-0003", c.Current!.ApiKey);
        Assert.Null(c.Current.Beta);   // not carried over from the older request
    }

    [Fact]
    public void ToString_never_shows_the_values()
    {
        var c = new ForwardedCredentials();
        c.Remember(FakeSecrets.Headers(authorization: "Bearer " + FakeSecrets.BearerToken));

        FakeSecrets.AssertNoSecret(c.Current!.ToString());
        FakeSecrets.AssertNoSecret(c.ToString()!);
    }

    [Fact]
    public void Only_the_held_flag_is_public()
    {
        var publicMembers = typeof(ForwardedCredentials)
            .GetMembers(System.Reflection.BindingFlags.Public | System.Reflection.BindingFlags.Instance)
            .Where(m => m.DeclaringType == typeof(ForwardedCredentials))
            .Select(m => m.Name)
            .Where(n => n is not ".ctor")
            .Order(StringComparer.Ordinal)
            .ToArray();

        Assert.Equal(["IsHeld", "Remember", "get_IsHeld"], publicMembers);
    }

    [Fact]
    public void Serializing_the_holder_shows_no_secret()
    {
        var c = new ForwardedCredentials();
        c.Remember(FakeSecrets.Headers(authorization: "Bearer " + FakeSecrets.BearerToken));

        FakeSecrets.AssertNoSecret(JsonSerializer.Serialize(c));
    }
}

public class CredentialCaptureTests
{
    private static (DefaultHttpContext ctx, ForwardedCredentials creds, RecordingHubContext hub) Context(int port, HeaderDictionary headers)
    {
        var creds = new ForwardedCredentials();
        var hub = new RecordingHubContext();
        var services = new ServiceCollection()
            .AddSingleton(creds)
            .AddSingleton<IHubContext<DashboardHub>>(hub)
            .BuildServiceProvider();
        var ctx = new DefaultHttpContext { RequestServices = services };
        ctx.Connection.LocalPort = port;
        foreach (var h in headers) ctx.Request.Headers[h.Key] = h.Value;
        return (ctx, creds, hub);
    }

    [Fact]
    public void An_api_request_on_port_8888_is_remembered_and_the_pages_get_only_the_flag()
    {
        var (ctx, creds, hub) = Context(8888, FakeSecrets.Headers());

        CaptureTransformProvider.RememberCredential(ctx);

        Assert.True(creds.IsHeld);
        var sent = Assert.Single(hub.Sent);
        Assert.Equal(DashboardHub.CredentialStateMessage, sent.Method);
        Assert.Equal("{\"held\":true}", sent.Json);
    }

    [Fact]
    public void A_second_request_sends_no_new_message()
    {
        var (ctx, _, hub) = Context(8888, FakeSecrets.Headers());
        CaptureTransformProvider.RememberCredential(ctx);
        CaptureTransformProvider.RememberCredential(ctx);

        Assert.Single(hub.Sent);
    }

    [Fact]
    public void Mcp_proxy_tokens_on_port_9999_are_never_held()
    {
        var (ctx, creds, hub) = Context(9999, FakeSecrets.Headers(authorization: "Bearer " + FakeSecrets.BearerToken));

        CaptureTransformProvider.RememberCredential(ctx);

        Assert.False(creds.IsHeld);
        Assert.Empty(hub.Sent);
    }
}

public class ModelListLoaderTests
{
    private const string ModelList = """
        {"data":[
          {"type":"model","id":"claude-opus-5-5","display_name":"Claude Opus 5.5","max_input_tokens":1000000,"max_tokens":128000},
          {"type":"model","id":"claude-haiku-4-5","display_name":"Claude Haiku 4.5","max_input_tokens":200000,"max_tokens":64000}
        ],"has_more":false,"first_id":"claude-opus-5-5","last_id":"claude-haiku-4-5"}
        """;

    private sealed class Setup
    {
        public required FakeUpstream Upstream { get; init; }
        public required ForwardedCredentials Credentials { get; init; }
        public required RequestStore Store { get; init; }
        public required ModelSpecsStore Specs { get; init; }
        public required RecordingHubContext Hub { get; init; }
        public required ModelListLoader Loader { get; init; }
    }

    private static Setup Create(FakeUpstream upstream, string upstreamUrl = "https://upstream.test",
        HeaderDictionary? remembered = null)
    {
        var creds = new ForwardedCredentials();
        if (remembered is not null) creds.Remember(remembered);
        var store = new RequestStore();
        var specs = new ModelSpecsStore();
        var hub = new RecordingHubContext();
        var config = new ApiUpstreamConfig(environmentValue: upstreamUrl, configValue: null);
        return new Setup
        {
            Upstream = upstream, Credentials = creds, Store = store, Specs = specs, Hub = hub,
            Loader = new ModelListLoader(config, creds, store, specs, hub, upstream),
        };
    }

    private static string AllVisibleData(Setup s, ModelListLoadResult result)
    {
        return JsonSerializer.Serialize(s.Store.GetAll(), RecordingProxy.Options)
            + string.Concat(s.Hub.Sent.Select(m => m.Json))
            + JsonSerializer.Serialize(result, RecordingProxy.Options);
    }

    [Fact]
    public async Task Without_a_credential_nothing_is_sent()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, ModelList));

        var result = await s.Loader.LoadAsync();

        Assert.False(result.Ok);
        Assert.Contains("send a prompt", result.Reason);
        Assert.Empty(s.Upstream.Requests);
        Assert.Equal(0, s.Store.Count);
    }

    [Fact]
    public async Task Sends_one_get_to_the_fixed_path_with_only_the_three_headers()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, ModelList), remembered: FakeSecrets.Headers());

        await s.Loader.LoadAsync();

        var sent = Assert.Single(s.Upstream.Requests);
        Assert.Equal("GET", sent.Method);
        Assert.Equal("https://upstream.test/v1/models?limit=1000", sent.Url);
        Assert.Null(sent.Body);
        Assert.Equal(["anthropic-beta", "anthropic-version", "x-api-key"], sent.Headers.Keys.Order());
        Assert.Equal(FakeSecrets.ApiKey, sent.Headers["x-api-key"]);
        Assert.Equal(FakeSecrets.Version, sent.Headers["anthropic-version"]);
        Assert.Equal(FakeSecrets.Beta, sent.Headers["anthropic-beta"]);
    }

    [Fact]
    public async Task A_bearer_token_is_sent_as_authorization()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, ModelList),
            remembered: FakeSecrets.Headers(apiKey: null, authorization: "Bearer " + FakeSecrets.BearerToken, beta: null));

        await s.Loader.LoadAsync();

        var sent = Assert.Single(s.Upstream.Requests);
        Assert.Equal(["Authorization", "anthropic-version"], sent.Headers.Keys.Order(StringComparer.Ordinal));
        Assert.Equal("Bearer " + FakeSecrets.BearerToken, sent.Headers["Authorization"]);
    }

    [Fact]
    public async Task Keeps_the_upstream_path_prefix()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, ModelList), "http://localhost:1234/gateway/",
            FakeSecrets.Headers());

        await s.Loader.LoadAsync();

        Assert.Equal("http://localhost:1234/gateway/v1/models?limit=1000", Assert.Single(s.Upstream.Requests).Url);
    }

    [Fact]
    public async Task Success_fills_the_model_list_and_the_buffer_with_the_credential_redacted()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, ModelList), remembered: FakeSecrets.Headers());

        var result = await s.Loader.LoadAsync();

        Assert.True(result.Ok);
        Assert.Equal(200, result.Status);
        Assert.Equal(2, result.ModelCount);
        Assert.Equal(2, s.Specs.Current!.Value.GetProperty("data").GetArrayLength());

        var captured = Assert.Single(s.Store.GetAll());
        Assert.Equal("GET", captured.Method);
        Assert.Equal("/v1/models?limit=1000", captured.Path);
        Assert.Equal(200, captured.StatusCode);
        Assert.Equal(CaptureTransformProvider.Redacted, captured.RequestHeaders["x-api-key"]);
        Assert.Equal(FakeSecrets.Version, captured.RequestHeaders["anthropic-version"]);

        Assert.Equal(["NewRequest", DashboardHub.ModelSpecsMessage], s.Hub.Sent.Select(m => m.Method));
        FakeSecrets.AssertNoSecret(AllVisibleData(s, result));
    }

    [Fact]
    public async Task A_failure_says_why_and_leaves_the_model_list_alone()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.Unauthorized,
                """{"type":"error","error":{"type":"authentication_error","message":"OAuth authentication is currently not supported."}}"""),
            remembered: FakeSecrets.Headers(apiKey: null, authorization: "Bearer " + FakeSecrets.BearerToken));

        var result = await s.Loader.LoadAsync();

        Assert.False(result.Ok);
        Assert.Equal(401, result.Status);
        Assert.Equal("authentication_error: OAuth authentication is currently not supported.", result.Reason);
        Assert.Null(s.Specs.Current);
        Assert.Equal(401, Assert.Single(s.Store.GetAll()).StatusCode);
        Assert.Equal(["NewRequest"], s.Hub.Sent.Select(m => m.Method));
        FakeSecrets.AssertNoSecret(AllVisibleData(s, result));
    }

    [Fact]
    public async Task A_credential_echoed_by_the_upstream_is_scrubbed()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.BadRequest,
                $$$"""{"type":"error","error":{"type":"invalid_request_error","message":"bad key {{{FakeSecrets.ApiKey}}} and token {{{FakeSecrets.BearerToken}}}"}}"""),
            remembered: FakeSecrets.Headers(authorization: "Bearer " + FakeSecrets.BearerToken));

        var result = await s.Loader.LoadAsync();

        Assert.False(result.Ok);
        Assert.Contains(CaptureTransformProvider.Redacted, result.Reason);
        FakeSecrets.AssertNoSecret(AllVisibleData(s, result));
    }

    [Fact]
    public async Task A_2xx_that_is_not_a_model_list_is_a_failure()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, """{"hello":"world"}"""), remembered: FakeSecrets.Headers());

        var result = await s.Loader.LoadAsync();

        Assert.False(result.Ok);
        Assert.Equal("The answer was not a model list.", result.Reason);
        Assert.Null(s.Specs.Current);
    }

    [Fact]
    public async Task A_redirect_is_not_followed_and_is_a_failure()
    {
        var s = Create(new FakeUpstream(_ => new HttpResponseMessage(HttpStatusCode.Found)
        {
            Headers = { Location = new Uri("https://elsewhere.test/") },
        }), remembered: FakeSecrets.Headers());

        var result = await s.Loader.LoadAsync();

        Assert.False(result.Ok);
        Assert.Equal(302, result.Status);
        Assert.Equal("HTTP 302", result.Reason);
        Assert.Single(s.Upstream.Requests);
    }

    [Fact]
    public void The_real_handler_follows_no_redirects_and_uses_no_proxy_or_cookies()
    {
        using var handler = ModelListLoader.CreateHandler();
        Assert.False(handler.AllowAutoRedirect);
        Assert.False(handler.UseProxy);
        Assert.False(handler.UseCookies);
    }

    [Fact]
    public async Task A_network_failure_is_reported_and_captured()
    {
        var s = Create(new FakeUpstream(_ => throw new HttpRequestException("Connection refused (upstream.test:443)")),
            remembered: FakeSecrets.Headers());

        var result = await s.Loader.LoadAsync();

        Assert.False(result.Ok);
        Assert.Null(result.Status);
        Assert.StartsWith("Could not reach the upstream: Connection refused", result.Reason);
        var captured = Assert.Single(s.Store.GetAll());
        Assert.Equal(result.Reason, captured.Error);
        FakeSecrets.AssertNoSecret(AllVisibleData(s, result));
    }

    [Fact]
    public async Task Clearing_the_buffer_keeps_the_credential_so_a_later_load_still_works()
    {
        var s = Create(FakeUpstream.Json(HttpStatusCode.OK, ModelList), remembered: FakeSecrets.Headers());
        s.Store.Add(new ProxiedRequest());

        s.Store.Clear();

        Assert.True(s.Credentials.IsHeld);
        Assert.True((await s.Loader.LoadAsync()).Ok);
    }
}

public class DashboardHubCredentialTests
{
    private static (DashboardHub hub, RecordingClients clients, ForwardedCredentials creds) Hub()
    {
        var creds = new ForwardedCredentials();
        var store = new RequestStore();
        var specs = new ModelSpecsStore();
        var hubContext = new RecordingHubContext();
        var loader = new ModelListLoader(new ApiUpstreamConfig(null, null), creds, store, specs, hubContext,
            new FakeUpstream(_ => throw new InvalidOperationException("no network in tests")));
        var hub = new DashboardHub(store, new HookEventStore(), new McpRequestStore(), new McpProxyConfig(), specs, creds, loader,
            new TokenLab(new ApiUpstreamConfig(null, null), creds, specs));
        var clients = new RecordingClients();
        hub.Clients = clients;
        return (hub, clients, creds);
    }

    [Fact]
    public async Task On_connect_the_page_gets_only_whether_a_credential_is_held()
    {
        var (hub, clients, creds) = Hub();
        creds.Remember(FakeSecrets.Headers(authorization: "Bearer " + FakeSecrets.BearerToken));

        await hub.OnConnectedAsync();

        var state = Assert.Single(clients.Proxy.Sent, m => m.Method == DashboardHub.CredentialStateMessage);
        Assert.Equal("{\"held\":true}", state.Json);
        FakeSecrets.AssertNoSecret(string.Concat(clients.Proxy.Sent.Select(m => m.Json)));
    }

    [Fact]
    public async Task On_connect_without_a_credential_it_says_so()
    {
        var (hub, clients, _) = Hub();

        await hub.OnConnectedAsync();

        Assert.Equal("{\"held\":false}",
            Assert.Single(clients.Proxy.Sent, m => m.Method == DashboardHub.CredentialStateMessage).Json);
    }

    [Fact]
    public async Task ClearAll_keeps_the_credential()
    {
        var (hub, _, creds) = Hub();
        creds.Remember(FakeSecrets.Headers());

        await hub.ClearAll();

        Assert.True(creds.IsHeld);
    }

    // The model list is not buffer data: Clear on any page empties the buffer but keeps the stored
    // model list, and sends nothing that would empty the Models page (no ModelSpecs message).
    [Fact]
    public async Task ClearAll_keeps_the_model_list()
    {
        var creds = new ForwardedCredentials();
        var store = new RequestStore();
        var specs = new ModelSpecsStore();
        var loader = new ModelListLoader(new ApiUpstreamConfig(null, null), creds, store, specs, new RecordingHubContext(),
            new FakeUpstream(_ => throw new InvalidOperationException("no network in tests")));
        var hub = new DashboardHub(store, new HookEventStore(), new McpRequestStore(), new McpProxyConfig(), specs, creds, loader,
            new TokenLab(new ApiUpstreamConfig(null, null), creds, specs));
        var clients = new RecordingClients();
        hub.Clients = clients;

        var modelList = new ProxiedRequest
        {
            Method = "GET",
            Path = "/v1/models?limit=1000",
            StatusCode = 200,
            ResponseBody = """{"data":[{"type":"model","id":"claude-test-1","display_name":"Claude Test 1"}],"has_more":false}""",
        };
        store.Add(modelList);
        Assert.True(specs.TryUpdate(modelList));

        await hub.ClearAll();

        Assert.Empty(store.GetAll());
        Assert.NotNull(specs.Current);
        Assert.Equal("claude-test-1", specs.Current!.Value.GetProperty("data")[0].GetProperty("id").GetString());
        Assert.DoesNotContain(clients.Proxy.Sent, m => m.Method == DashboardHub.ModelSpecsMessage);
    }
}

// ---------- Test doubles ----------

/// <summary>A fake Anthropic upstream: records each request (URL, method, headers, body) and answers from a function.</summary>
internal sealed class FakeUpstream(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
{
    internal sealed record Seen(string Method, string Url, Dictionary<string, string> Headers, string? Body);

    public List<Seen> Requests { get; } = [];

    public static FakeUpstream Json(HttpStatusCode status, string body) =>
        new(_ => new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var headers = request.Headers.ToDictionary(h => h.Key, h => string.Join(", ", h.Value));
        var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
        lock (Requests) Requests.Add(new Seen(request.Method.Method, request.RequestUri!.ToString(), headers, body));
        return respond(request);
    }
}

/// <summary>Records every SignalR message as it would be serialized (the hub's camelCase JSON).</summary>
internal sealed class RecordingProxy : IClientProxy
{
    internal static readonly JsonSerializerOptions Options = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    internal sealed record Message(string Method, string Json);

    public List<Message> Sent { get; } = [];

    public Task SendCoreAsync(string method, object?[] args, CancellationToken cancellationToken = default)
    {
        Sent.Add(new Message(method, string.Join(",", args.Select(a => JsonSerializer.Serialize(a, Options)))));
        return Task.CompletedTask;
    }
}

internal class RecordingClients : IHubCallerClients, IHubClients
{
    public RecordingProxy Proxy { get; } = new();

    public IClientProxy Caller => Proxy;
    public IClientProxy Others => Proxy;
    public IClientProxy All => Proxy;
    public IClientProxy OthersInGroup(string groupName) => Proxy;
    public IClientProxy AllExcept(IReadOnlyList<string> excludedConnectionIds) => Proxy;
    public IClientProxy Client(string connectionId) => Proxy;
    public IClientProxy Clients(IReadOnlyList<string> connectionIds) => Proxy;
    public IClientProxy Group(string groupName) => Proxy;
    public IClientProxy GroupExcept(string groupName, IReadOnlyList<string> excludedConnectionIds) => Proxy;
    public IClientProxy Groups(IReadOnlyList<string> groupNames) => Proxy;
    public IClientProxy User(string userId) => Proxy;
    public IClientProxy Users(IReadOnlyList<string> userIds) => Proxy;
}

internal sealed class RecordingHubContext : IHubContext<DashboardHub>
{
    private readonly RecordingClients _clients = new();

    public List<RecordingProxy.Message> Sent => _clients.Proxy.Sent;
    public IHubClients Clients => _clients;
    public IGroupManager Groups => throw new NotSupportedException();
}
