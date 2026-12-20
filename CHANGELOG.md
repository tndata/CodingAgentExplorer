# Changelog

All notable changes to Coding Agent Explorer are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Releases are source only: there are no binary downloads.

## [Unreleased]

### Added

- **Models page:** an overview of the current Anthropic models and their key parameters.
- **Agent Timeline:** two sample prompts on the empty page, each with a Copy button, to show subagents in action in one go.
- **Cost page:** where the tokens of one session went. The first panel shows the session totals (input split into cache read, cache write and uncached, output, thinking when the API reports it, cache hit rate) with a plain-words tooltip on every figure, what caching saved as a percentage, a diagram of one request through the API and its cache with the cache breakpoint, and the most expensive prompts with their largest request. The second panel shows one bar per main-thread request (cache read, cache write, uncached), where each prompt starts, and where the cache was reset (model changed, or cause unknown). More panels follow.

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

[Unreleased]: https://github.com/tndata/CodingAgentExplorer/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/tndata/CodingAgentExplorer/releases/tag/v0.1.0
