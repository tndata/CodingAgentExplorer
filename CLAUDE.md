# CodingAgentExplorer

ASP.NET Core reverse proxy using YARP that sits between AI coding agents (such as Claude Code) and their LLM API endpoints. Captures all API traffic including streaming SSE responses and exposes a real-time web dashboard via SignalR.

## Architecture

- **Port 8888** (`localhost`): YARP reverse proxy forwarding to LLM API (HTTP)
- **Port 9999** (`localhost`): YARP reverse proxy forwarding to MCP server (HTTP), destination configured at runtime
- **Port 5000** (`localhost`): Dashboard (HTTP)
- **Port 5001** (`localhost`): Dashboard (HTTPS; the browser opens only when started from Visual Studio, through `launchSettings.json`)
- Single NuGet dependency in the app (`Yarp.ReverseProxy`); unit tests in `CodingAgentExplorer.Tests` (xUnit)

## Build & Run

```bash
dotnet build
dotnet run --project CodingAgentExplorer
dotnet test
```

## Smoke test

With the app running, `node scripts/smoke.mjs` sends a fixed set of requests (no API key, no model tokens) and checks what was captured. `node scripts/capture-summary.mjs` prints a compact summary of the captured traffic (`--json`, `--clear`). Add `--claude` to the smoke test for one tiny `claude -p` call through the proxy. Needs Node 22 or later.

`node scripts/test-agents.mjs` tests the agent attribution and labels shared by the Conversation View and the Agent Timeline (`wwwroot/js/agents.js`). `node scripts/test-timeline.mjs` tests the Agent Timeline's data model (`wwwroot/js/timeline-model.js`). `node scripts/test-model-specs.mjs` tests the shared model list helper (`wwwroot/js/model-specs.js`), and `node scripts/test-models.mjs` tests the Models page's table model, empty states and tooltip texts (`wwwroot/js/models-model.js`). `node scripts/test-cost.mjs` tests the Cost page's data model and the shared token helper (`wwwroot/js/cost-model.js`, `wwwroot/js/tokens.js`). `node scripts/test-context.mjs` tests the Context page's data model (`wwwroot/js/context-model.js`). `node scripts/test-token-lab.mjs` tests the Token lab's data model (`wwwroot/js/token-lab-model.js`) and that its limits equal those in `TokenLab.cs`. All seven use hand-made data and need no running app. The C# side of the Models page is covered by `ModelSpecsStoreTests.cs` and `ModelListLoaderTests.cs` in `CodingAgentExplorer.Tests` (`dotnet test`), the C# side of the Token lab by `TokenLabTests.cs` (a fake upstream, no network).

## Publish

**Windows:**
```bat
publish.bat
```

**macOS / Linux:**
```bash
bash publish.sh
```

Each script builds both projects for the current platform. Outputs to `Published/` (gitignored):
- `Published\CodingAgentExplorer\` - framework-dependent, requires .NET 10 runtime
- `Published\HookAgent\HookAgent.exe` - single-file, current platform (Windows: win-x64; macOS/Linux: detected at build time)

## Usage with Claude Code

Set the API base URL to point at the proxy:

```bash
export ANTHROPIC_BASE_URL=http://localhost:8888
```

Then use Claude Code normally. All requests flow through the proxy and appear on the dashboard at `https://localhost:5001`.

## MCP Observer

The MCP Observer proxies traffic between Claude Code and any MCP server on port 9999. The destination URL is configured at runtime via the dashboard at `https://localhost:5001/mcp/index.html`.

Register the proxy as an MCP server in Claude Code:

```bash
claude mcp add --transport http mcp_proxy http://localhost:9999
```

The destination URL is checked like the API upstream (`ApiUpstreamConfig.TryNormalize`: http or https, no user name or password, no query or fragment; the endpoint returns 400 otherwise), stored in `McpProxyConfig` (singleton) and triggers a YARP config reload via `IChangeToken` when updated. SSE keep-alive GET requests to `/` with no body are silently dropped and not stored.

## Project Structure

- `Program.cs` - App setup: YARP, SignalR, dual-port Kestrel, API endpoints
- `Models/` - DTOs: ProxiedRequest, ClaudeRequestBody, SseEvent, HookEvent, McpDestinationRequest, ApiUpstreamRequest
- `Services/RequestStore.cs` - In-memory circular buffer (ConcurrentQueue, max 1000)
- `Services/HookEventStore.cs` - In-memory store for hook events
- `Services/McpRequestStore.cs` - In-memory store for MCP requests (max 500)
- `Services/McpProxyConfig.cs` - Holds the runtime MCP destination URL, signals YARP on change
- `Services/ApiUpstreamConfig.cs` - Where port 8888 forwards to: startup value (env `CODING_AGENT_EXPLORER_UPSTREAM_URL`, then `ApiUpstream:Url` in appsettings.json, then api.anthropic.com) plus a runtime override from the Settings page; validates URLs, keeps a path prefix, signals YARP on change
- `Services/DashboardRequestGuard.cs` - Loopback Host header, and Origin (if sent) must be the dashboard on 5000/5001. `Middleware` applies it to every request on the dashboard ports (pages, hook endpoint and the SignalR hub, 403 otherwise); `Filter` gives the settings endpoints a readable 403 message
- `Services/ListeningPortGuard.cs` - Middleware: the port in the Host header must be the port the request arrived on (421 otherwise), so a request cannot reach the dashboard through 8888 or the proxy through 5000
- `Services/ModelSpecsStore.cs` - The latest successful first-page `GET /v1/models` response (a body with a `data` array, no `after_id` or `before_id`), in memory, separate from `RequestStore`: Clear keeps it, a restart drops it. Fed by any captured model list (Claude Desktop's own call or the Models page button) and sent to the pages as `ModelSpecs`. Holds only the response body, never headers
- `Services/ForwardedCredentials.cs` - Holds the credential headers (`x-api-key`, `Authorization`) plus `anthropic-version` and `anthropic-beta` of the most recent request on port 8888, taken before redaction by `CaptureTransformProvider.RememberCredential`. Never the MCP proxy's tokens on 9999. Memory only; Clear keeps it. Public surface is only `IsHeld` and `Remember`; the values are internal and `ToString` hides them
- `Services/TokenLab.cs` - The Token lab's two tools, sent straight to the active API upstream with only the four held headers: `CountAsync` (`POST /v1/messages/count_tokens` per model in `ModelSpecsStore`, plus a one-character probe whose count minus 1 is the message wrapper that is subtracted) and `RunEffortAsync` (streamed `POST /v1/messages` per effort level, one at a time from the lowest, `max_tokens` 32,000 or the model's own lower limit, `thinking: adaptive` when the model lists it). Never touches `RequestStore`
- `Services/ModelListLoader.cs` - The Models page's one outbound request: `GET <active API upstream>/v1/models?limit=1000` with only the four held headers. Adds the result to `RequestStore` (redacted, and scrubbed of any echoed credential) and to `ModelSpecsStore`
- `Proxy/CaptureTransformProvider.cs` - YARP ITransformProvider for request/response capture
- `Proxy/DynamicProxyConfigProvider.cs` - Dynamic YARP config for Claude (8888) and MCP (9999) routes
- `Hubs/DashboardHub.cs` - SignalR hub for real-time dashboard updates. On connect it also sends `ModelSpecs` and `CredentialState` (`{ held: bool }`, also sent when a credential is first held); `LoadModelOverview()` (no arguments) runs `ModelListLoader`; `CountTokens(text)` and `RunEffortLevels(model, prompt)` stream the Token lab's results to the caller only, and cancelling the stream cancels the outbound requests
- `wwwroot/` - Dashboard SPA (vanilla HTML/JS/CSS + SignalR client)
- `wwwroot/js/agents.js` - Pure ES module (no DOM) shared by the Conversation View's agent dropdown and the Agent Timeline: attributes each request to the main thread or a subagent, builds the entry labels, and finds spawns and reports; imported by `conversation.js`, `timeline-model.js` and `scripts/test-agents.mjs`
- `wwwroot/js/nav.js` - Shared navigation bar for every page except the start page (Home, Inspector, Conversation, Agent Timeline, Context, Cost, Models, Token lab, MCP Observer, Settings). Each page has `<nav class="toolbar" data-nav="<page>"></nav>` followed directly by a plain `<script src="../js/nav.js"></script>` (not deferred, not a module), so the bar is built before the first paint; `data-nav` names the current page, empty on the Request Inspector (`/request/`)
- `wwwroot/timeline/` - Agent Timeline page
- `wwwroot/js/timeline-model.js` - Pure ES module (no DOM) for the Agent Timeline: `buildTimeline(requests)` returns the rows, the agents (spawn row, return row, request count, column) and the session dividers, plus the prompt snippet per row; imported by `timeline.js` and by `scripts/test-timeline.mjs`
- `wwwroot/js/timeline.js` - Agent Timeline rendering (HTML rows and one SVG for lines and dots), SignalR live updates and clicks
- `wwwroot/css/timeline.css` - Agent Timeline styles, light and dark theme through `theme.css`
- `wwwroot/js/model-specs.js` - Pure ES module (no DOM) for the stored model list, used by the Models page: `modelListOf(specs)`, `findModelSpecs` (exact id, then ignoring case and spaces, then without a trailing `[...]` tag such as `[1m]`; no prefix or family guessing) and `maxInputTokensOf` (no page uses it at the moment); imported by `models-model.js` and `scripts/test-model-specs.mjs`
- `wwwroot/cost/` - Cost page with four panels: "Where did my tokens go?" (session totals), "One request up close", "Your prompts" and a first version of "What did the cache save?" (main thread only)
- `wwwroot/js/cost-model.js` - Pure ES module (no DOM) for the Cost page: `listSessions` (same session rules as the Agent Timeline, requests in time order), `summarizeSession` (session totals, request rows, top prompts with their largest request, the caching effect), `buildPrompts`, `requestRowsOf`, `topPromptsOf`, `breakdownOf`, `describeCaching`, `describePay`, and for "What did the cache save?" `contextChartOf` (main-thread bars, prompt starts, cache resets) and `cacheResetOf` (each model has its own cache: a reset reads at least `RESET_MIN_LOST` (1,000) tokens less from the cache than the previous main-thread request of the same model read plus wrote, cause "cause unknown" (smaller drops are token-count drift); the first request of a model new to the session that writes more than it reads is a reset with the cause "model changed"; any other reset on the first request after a compaction, known from the `x-claude-code-context-compacted` header or from the summary request before it, has the cause "compacted"); imported by `cost.js` and `scripts/test-cost.mjs`
- `wwwroot/js/tokens.js` - Pure ES module (no DOM), the shared token helper: `requestTokens` (total input = input + cache read + cache write), `usageDetailsOf` (`thinking_tokens` and the `cache_creation` 5m/1h split from the raw response, null when not sent) `measureCharsPerToken` (pooled per model over append-only pairs that add at least `MIN_PAIR_CHARS` of countable text, `MIN_RATIO_PAIRS`) and `requestCost` and `cachingEffect` (the "You pay for" calculation and the one table of price multipliers, with its source and date; update it when Anthropic's prices change). Only the Cost page uses it so far
- `wwwroot/js/cost.js` - Cost page rendering, SignalR live updates and the session dropdown (options updated in place)
- `wwwroot/css/cost.css` - Cost page styles, light and dark theme through `theme.css`
- `wwwroot/context/` - Context page: one chart, "How big is each request?", only about size (caching, prices and output belong to the Cost page)
- `wwwroot/js/context-model.js` - Pure ES module (no DOM) for the Context page: `contextSizeOf` (bars from `contextChartOf` in `cost-model.js`, so both pages agree on requests and prompts, plus the estimated parts), `PARTS` (the stacking order), `partCharsOf` (characters per part of a request body), `splitTokens` (the exact total divided by those characters), `classifyUserText` and `classifyNote` (recognise instruction files, reminders and skills by their wording), `layoutBars`. Imported by `context.js` and `scripts/test-context.mjs`
- `wwwroot/js/context.js` - Context page rendering, SignalR live updates, the session dropdown and the numbers per bar (hover, click to pin)
- `wwwroot/css/context.css` - Context page styles, loaded after `cost.css` (page frame, panel and session dropdown), larger text than the other pages, one colour per part and theme
- `wwwroot/models/` - Models page
- `wwwroot/js/models-model.js` - Pure ES module (no DOM) for the Models page: `buildModelsTable` groups the models by `line` (`LINE_ORDER` fable, opus, sonnet, haiku, then any other line by newest release), newest first; `detailLinesOf` builds the expanded detail; `emptyStateOf` picks the empty-state text, button state and status line from `CredentialState`; the tooltip texts (`CAPABILITY_TOOLTIPS`, `THINKING_MODE_TOOLTIPS`) are keyed by the API's names and say what a feature is, never a fact about a model. Imported by `models.js` and `scripts/test-models.mjs`
- `wwwroot/js/models.js` - Models page rendering, SignalR (`ModelSpecs` and `CredentialState` only, never the request buffer) and the "Load model overview" button
- `wwwroot/css/models.css` - Models page styles, light and dark theme through `theme.css`
- `wwwroot/token-lab/` - Token lab page
- `wwwroot/js/token-lab-model.js` - Pure ES module (no DOM) for the Token lab: `SAMPLES` and `DEFAULT_PROMPT` (the start texts, filled in once at page load and only into an empty box), `setupOf` (the steps at the top: a credential, then the model list), `blockedReason` (why a button is disabled), `buildCountTable`, `effortModelsOf` (Sonnet, Opus and Haiku models with effort levels), `buildEffortRows` (answer tokens = `output_tokens` minus `thinking_tokens`; not split when the API does not report thinking) and the texts. `MAX_OUTPUT_TOKENS` and `MAX_TEXT_LENGTH` must equal the constants in `TokenLab.cs`. Imported by `token-lab.js` and `scripts/test-token-lab.mjs`
- `wwwroot/js/token-lab.js` - Token lab rendering and the two SignalR streams
- `wwwroot/css/token-lab.css` - Token lab styles, loaded after `models.css` (the setup steps reuse its empty-state styles), larger text than the other pages, light and dark theme through `theme.css`
- `wwwroot/mcp/` - MCP Observer page
- `wwwroot/settings/` - Settings page (API upstream, `GET`/`POST /api/settings/api-upstream`)
- `HookAgent/` - Single-file CLI tool used as a Claude Code hook command. Claude Code waits for it, so it must be fast and never throw: on Windows, which is slow to refuse a connection, it exits at once when nothing listens on port 5000 (`PortCheck`; not on other systems, where the check could miss a dashboard on the host of WSL or a container), and the call to the dashboard has a 900 ms timeout
- `publish.bat` - Publishes both projects to `Published/` (Windows, win-x64 HookAgent)
- `publish.sh` - Publishes both projects to `Published/` (detects current platform for HookAgent)

## Published Descriptions

Published blog posts and a conference talk describe this tool's ports, views, hook setup and MCP Observer (links in `README.md`). When you change any of that, say so, so the posts can be updated. Never rename ports, endpoints or hook setup without asking.

## Writing Style

- Never use em dashes (—) in README.md or any documentation. Use a comma, hyphen, colon, or reword the sentence instead.
- Never use a dash (hyphen) between two sentences or clauses as a separator. Use a period, comma, colon, or reword instead.

## Key Design Decisions

- YARP `ITransformProvider` for intercepting requests/responses (not middleware)
- `SuppressResponseBody = true` + manual line-by-line forwarding for SSE streaming
- Kestrel: port 8888 (HTTP proxy), port 9999 (MCP proxy), port 5000 (HTTP dashboard), port 5001 (HTTPS dashboard)
- API keys are redacted from stored request headers
- Streaming SSE events are parsed to extract token usage, message ID, stop reason, and time-to-first-token
- MCP destination URL is held in `McpProxyConfig` singleton; changing it cancels a `CancellationTokenSource` to signal YARP to reload routes via `DynamicProxyConfigProvider`
- MCP SSE keep-alive polling (GET / with no body) is filtered out in `StoreAndNotify` before reaching the store or SignalR
- Agent filter in the Conversation View is browser-only and does not depend on hint headers: the `x-claude-code-agent-id` header means that subagent; `cc_is_subagent=true` in the `system[0]` billing line without the header means "Subagent (unknown)"; anything else is the main thread (this includes prompt suggestions and title requests). Labels come from the `Agent` tool_use joined to its tool_result (`agentId: <id>`) by `tool_use_id`. Hook events and non-message requests are shown only under "All". The selection is not stored and resets on reload and on Clear
- The Agent Timeline is browser-only too and uses the same attribution and labels as the agent filter, so the two always agree. Deep links: `/conversation/index.html?agent=<filter value>` selects an agent after `History` (an unknown value falls back to All), `#req-<id>` scrolls to and highlights that request card, and `/inspector/index.html?id=<id>` selects that row. URL values are only compared with known ids, never inserted as HTML
- The Context page's split is an estimate and is always shown with "≈"; only the total is exact. The API has no field that says what the tokens were, and Claude Code sends CLAUDE.md, lists and notes as text in the messages, so they are recognised by their wording (checked with Claude Code 2.1.357) and anything not recognised counts as history. "Current prompt" is the text the user typed in the last user message that has any, so it stays the same through the tool rounds of one prompt; tool calls and results are always history. When a new version changes the wording, update the constants in `context-model.js` and its tests: `Codebase and user instructions are shown below.` starts the instruction files, `Contents of <path>:` one that is loaded later, `Base directory for this skill:` a skill in use, `CRITICAL: Respond with TEXT ONLY.` and `This session is being continued from a previous conversation` the text of a compaction (history, not a prompt), and a message with the role `system` holds the environment, skill, agent and tool lists. An image or PDF counts as a fixed number of characters, and thinking sent back without its text counts as none
- The Models page shows only what `/v1/models` returns: no model facts are hard-coded (the only built-in fact is the display order of the model lines), and the page does not read the request buffer. Claude Desktop calls `/v1/models` itself; the Claude Code CLI does not, which is why the page has a "Load model overview" button
- The app makes requests of its own with the user's credentials in two places only: this button and the Token lab (next point). The button is locked down: it runs only on a click (never automatically, one load at a time), the hub method takes no arguments, the URL is the active API upstream (`ApiUpstreamConfig.ActiveUrl`) plus the fixed `/v1/models?limit=1000`, and only the four held headers are sent. Its `HttpClient` follows no redirects (a redirect could carry `x-api-key` to another host), uses no cookies and no system proxy, has a 30 second timeout, and is not created through `IHttpClientFactory`, so no logging handler sees the headers
- The Token lab follows the same rules (`ModelListLoader.CreateHandler`, only the four held headers, fixed paths, only on a click, one count and one run at a time) with these differences: the page supplies a text (max 200,000 characters) and a model id that must be in the stored model list, the effort run costs real tokens, and nothing is added to `RequestStore`, so the capture and the Cost page never see it. Errors and answers are scrubbed of the credential before they are sent to the page. Closing the page or Stop cancels the running request. The hub accepts messages up to 2 MB (the default is 32 KB) so that a long text fits
- The held credential never leaves the server: only the `held` flag reaches the pages, the captured copy of the button's request goes through the normal header redaction, and a response that echoes the credential is scrubbed before it is stored. The hub is reachable only on 5000/5001 (`RequireHost`), behind `DashboardRequestGuard.Middleware` (loopback Host, dashboard Origin), so another web page cannot connect to it. Review any change to these rules as a possible key leak
- `/v1/models` accepts both an API key and a Claude account sign-in (OAuth token with the `oauth-2025-04-20` beta), checked live with Claude Code 2.1.352 on 2026-12-18. Without credentials it returns 401
