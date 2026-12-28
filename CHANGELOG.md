# Changelog

All notable changes to Coding Agent Explorer are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Releases are source only: there are no binary downloads.

## [Unreleased]

## [0.2.0] - 2026-12-28

### Added

- **Claude Desktop is now officially supported:** API requests in gateway mode with a Claude API key, hook events and MCP traffic. The setup is described in [Using the Coding Agent Explorer with Claude Desktop](https://nestenius.se/ai/using-coding-agent-explorer-with-claude-desktop/).
- **Models page:** an overview of the current Anthropic models and their key parameters.
- **Agent Timeline:** two sample prompts on the empty page, each with a Copy button, to show subagents in action in one go.
- **Cost page:** where the tokens of one session went. The first panel shows the session totals (input split into cache read, cache write and uncached, output, thinking when the API reports it, cache hit rate) with a plain-words tooltip on every figure, and what caching saved as a percentage. "One request up close" is a diagram of one request through the API and its cache with the cache breakpoint. "Your prompts" lists the most expensive prompts, in prompt order, with their largest request. The fourth panel, "What did the cache save?", shows two bars per main-thread request (what was sent, split into cache read, cache write and uncached, and what you pay for), where each prompt starts, and where the cache was reset (model changed, compacted, or cause unknown). "You pay for" is the cost in tokens at the normal input price of the model, with the cache and output prices counted in. It is also shown under the request diagram, with how much cheaper or more expensive than without a cache, and per prompt next to what was sent. A repeated prompt with the same text counts as a new prompt when Claude Code sends the `x-claude-code-prompt-id` header (`CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`, set by the `EnableProxy` scripts).
- **Context page:** how big each request is. One bar per main-thread request, grouped by prompt and updated live, with the exact number of tokens sent written on it. Each bar is coloured by content: tools, system prompt, CLAUDE.md, skills and reminders, history, and the current prompt. The API reports only the total, so the split is an estimate, from each part's share of the text in the request. Hover or click a bar for the numbers.
- **Token lab page:** two small tools for trying things out. "Characters per token" counts the same text with every model in the model list and shows tokens, characters per token and the difference from the lowest (free, approximate). "Effort levels" sends one prompt to a Sonnet, Opus or Haiku model once per effort level and shows thinking tokens, answer tokens, time and the answers side by side; it costs real tokens, has an output limit per level and a Stop button. Sample texts (English, C# code, Swedish) and a start prompt are included. The requests go straight to the API with the credentials from the most recent request through the proxy, and are not captured.
- **HTTP Inspector:** a tooltip on every column header that says what the column shows.

### Changed

- **HookAgent sample settings:** `showThinkingSummaries` is on, so sessions started with them show thinking summaries in the Conversation View.
- **HookAgent sample settings:** two new hook events, `Interrupt` (a turn is interrupted, for example with Esc) and `PreSkillShellCommand` (a skill runs a shell command while it loads). The samples now register 33 of the 35 hook events. Claude Code older than 2.1.335 shows a warning at start for events it does not know.
- **Conversation View:** `Interrupt` cards show the reason, and `PreSkillShellCommand` cards show the skill.
- **Conversation View:** clearer labels. The collapsed earlier messages are headed "Messages" instead of "Context", messages with the `system` role are labelled "System (added by the agent)", and a thinking block without text says that the text is not included, with a hint to set `showThinkingSummaries` in Claude Code.
- **HTTP Inspector:** the Stream column is gone from the request list. The request details still show whether a request was streamed.

### Fixed

- **HookAgent sample settings:** the hooks failed with "No such file or directory" when the agent changed folder, because the command path was relative. The path now starts with `${CLAUDE_PROJECT_DIR}`. Copy the sample file again to get the fix.
- **HookAgent sample settings:** the setup steps in the file gave a start command that fails in the repo root. It is now `dotnet run --project CodingAgentExplorer`, and the step says where to run it.
- **HookAgent:** when the dashboard was not running, every hook event could delay Claude Code by several seconds on Windows. HookAgent now exits at once when the dashboard is not running, and waits less than a second for a dashboard that does not reply. Publish again and copy the new HookAgent to your folders to get the fix.
- **Cost page:** Claude Opus 5.6 and Claude Sonnet 5.6 were missing from the price table, so what caching saved and "You pay for" could not be computed for them.
- **Conversation View:** the legend behind the info icon on each request now explains "Context" and "New In", as shown in the bar, instead of "In".
- **Start page:** the footer no longer covers the last cards.
- **MCP Observer:** the requests are listed in the order they started. A slow request was listed after faster ones that started later, until the page was reloaded.

## [0.1.0] - 2026-12-18

The first versioned release. It covers everything built so far.

### Added

- **Reverse proxy** on port 8888 between Claude Code and the Anthropic API (ASP.NET Core and YARP), with a real-time web dashboard on ports 5000 and 5001 (SignalR).
- **HTTP Inspector:** every request and response with full headers, bodies, streaming SSE events, token usage, model and timing (including time to first token). Copy buttons for the request headers, the request body and the response headers.
- **Request Inspector:** opens a captured JSON request body as a collapsible tree in a new tab ("Tree view" in the HTTP Inspector).
- **Conversation View:** the API traffic as a readable chat-style feed with messages, tool calls, responses and hook events in order. USER and SYSTEM blocks can be collapsed.
- **Agent filter** in the Conversation View: All, Main thread, or one entry per subagent, based on the `x-claude-code-agent-id` header.
- **Agent Timeline:** a git-graph view of a run, with the main agent as a spine and each subagent as a branch from its start to its report.
- **Shared navigation bar** across the dashboard pages.
- **MCP Observer:** a proxy on port 9999 for HTTP-based MCP servers, with Pretty and Raw views of the JSON-RPC traffic.
- **HookAgent:** a companion CLI that sends Claude Code hook events to the dashboard, with sample settings for Windows and for macOS and Linux (31 of the 33 hook events).
- **Settings page** and configuration for the API upstream (Settings page, `CODING_AGENT_EXPLORER_UPSTREAM_URL`, or `appsettings.json`), so the proxy can forward to any server that speaks the Anthropic Messages API. Contributed by [Marek Kacprzak](https://github.com/marekkacprzak).
- **Light and dark themes**, with the choice remembered across sessions.
- **Scripts** to point Claude Code at the proxy (`EnableProxy` and `DisableProxy` for cmd, PowerShell and Bash), to publish both projects (`publish.bat`, `publish.sh`), and to set up a demo folder on Windows (`SetupDemoFolder.bat`).
- **Security measures:** the proxy listens on localhost only, credential headers are redacted in the captured data, the settings endpoints accept requests only from the dashboard, and captured data is kept in memory only.

[Unreleased]: https://github.com/tndata/CodingAgentExplorer/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/tndata/CodingAgentExplorer/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/tndata/CodingAgentExplorer/releases/tag/v0.1.0
