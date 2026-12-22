using CodingAgentExplorer.Services;
using Microsoft.AspNetCore.SignalR;

namespace CodingAgentExplorer.Hubs;

internal class DashboardHub : Hub
{
    // The latest /v1/models response (or null), sent on connect and when it changes.
    internal const string ModelSpecsMessage = "ModelSpecs";

    // Whether the server holds a credential from a forwarded request: { held: true/false }, never the
    // credential itself. Sent on connect and when it changes. Enables "Load model overview" on the Models page and the Token lab.
    internal const string CredentialStateMessage = "CredentialState";

    internal static object CredentialState(bool held) => new { held };

    private readonly RequestStore _store;
    private readonly HookEventStore _hookStore;
    private readonly McpRequestStore _mcpStore;
    private readonly McpProxyConfig _mcpConfig;
    private readonly ModelSpecsStore _modelSpecs;
    private readonly ForwardedCredentials _credentials;
    private readonly ModelListLoader _modelListLoader;
    private readonly TokenLab _tokenLab;

    public DashboardHub(RequestStore store, HookEventStore hookStore,
        McpRequestStore mcpStore, McpProxyConfig mcpConfig, ModelSpecsStore modelSpecs,
        ForwardedCredentials credentials, ModelListLoader modelListLoader, TokenLab tokenLab)
    {
        _tokenLab = tokenLab;
        _credentials = credentials;
        _modelListLoader = modelListLoader;
        _store = store;
        _hookStore = hookStore;
        _mcpStore = mcpStore;
        _mcpConfig = mcpConfig;
        _modelSpecs = modelSpecs;
    }

    public override async Task OnConnectedAsync()
    {
        await Clients.Caller.SendAsync("History", _store.GetAll());
        await Clients.Caller.SendAsync("HookHistory", _hookStore.GetAll());
        await Clients.Caller.SendAsync("McpHistory", _mcpStore.GetAll());
        await Clients.Caller.SendAsync("McpConfigChanged", new { destinationUrl = _mcpConfig.DestinationUrl });
        await Clients.Caller.SendAsync(ModelSpecsMessage, _modelSpecs.Current);
        await Clients.Caller.SendAsync(CredentialStateMessage, CredentialState(_credentials.IsHeld));
        await base.OnConnectedAsync();
    }

    // The model list is not part of the buffer, so Clear leaves it in place.
    public async Task ClearAll()
    {
        _store.Clear();
        _hookStore.Clear();
        _mcpStore.Clear();
        await Clients.All.SendAsync("Cleared");
        await Clients.All.SendAsync("McpCleared");
    }

    // "Load model overview" on the Models page: one GET /v1/models?limit=1000 with the held credential.
    // Takes no arguments, so nothing from the browser reaches the outbound call. The credential and the
    // model list survive Clear (neither is buffer data).
    public Task<ModelListLoadResult> LoadModelOverview() => _modelListLoader.LoadAsync();

    // The Token lab's two tools. Both are streams: results go only to the page that asked, one by one, and a
    // cancelled stream (Stop, or the page closing) cancels the outbound requests. The page supplies only a
    // text and a model id, which must be in the stored model list.
    public IAsyncEnumerable<TokenCountEvent> CountTokens(string? text, CancellationToken cancellationToken) =>
        _tokenLab.CountAsync(text, cancellationToken);

    public IAsyncEnumerable<EffortEvent> RunEffortLevels(string? model, string? prompt, CancellationToken cancellationToken) =>
        _tokenLab.RunEffortAsync(model, prompt, cancellationToken);

    public async Task ClearMcp()
    {
        _mcpStore.Clear();
        await Clients.All.SendAsync("McpCleared");
    }
}
