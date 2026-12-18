// Agent attribution and labels for the Conversation View's agent filter and the Agent Timeline.
// Pure logic: no DOM and no SignalR, so it can be tested with Node (scripts/test-agents.mjs).
//
// Attribution (works with and without CLAUDE_CODE_GATEWAY_HINT_HEADERS, in the CLI and in Desktop):
//   - a request with the x-claude-code-agent-id header belongs to that subagent;
//   - a request without that header but with cc_is_subagent=true in the billing line (system[0])
//     belongs to "Subagent (unknown)";
//   - any other request belongs to the main thread. That includes the prompt suggestion and title
//     requests, which carry neither marker.
//
// Labels: "#<n> <subagent_type>: <description>", from the Agent tool_use that started the subagent.
// The join is tool_use id, then its tool_result (text with "agentId: <id>"), then the agent-id header.
// When the Agent call is not in the buffer the label falls back to "#<n> Subagent <first 8 characters>".

export const FILTER_ALL = "all";
export const FILTER_MAIN = "main";
export const FILTER_UNKNOWN = "unknown-subagent";
const AGENT_PREFIX = "agent:";

const AGENT_ID_HEADER = "x-claude-code-agent-id";
const SPAWN_TOOL_NAMES = new Set(["Agent", "Task"]);
const AGENT_ID_IN_RESULT = /agentId:\s*([A-Za-z0-9_-]+)/;

// Request objects are replaced (not mutated) when the server sends an update,
// so results are cached per object.
const attributionCache = new WeakMap();
const spawnCache = new WeakMap();
const returnCache = new WeakMap();

export function filterValueForAgent(agentId) {
    return AGENT_PREFIX + agentId;
}

// Header lookup ignoring case: the server stores header names as the client sent them.
export function getHeader(headers, name) {
    if (!headers) return null;
    const wanted = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === wanted) return headers[key];
    }
    return null;
}

function parseBody(bodyStr) {
    if (!bodyStr || typeof bodyStr !== "string") return null;
    try {
        const obj = JSON.parse(bodyStr);
        return obj && typeof obj === "object" ? obj : null;
    } catch {
        return null;
    }
}

function blockText(block) {
    if (typeof block === "string") return block;
    if (typeof block?.text === "string") return block.text;
    return "";
}

// True when the first system block (the billing line) has cc_is_subagent=true.
export function hasSubagentBillingFlag(req) {
    const body = req?.requestBody;
    if (typeof body !== "string" || !body.includes("cc_is_subagent=true")) return false;
    const parsed = parseBody(body);
    if (!parsed) return false;
    return /(^|[\s;])cc_is_subagent=true(;|\s|$)/.test(firstSystemText(parsed.system));
}

// The text of the first system block: system[0] when system is an array, the whole string when it
// is a string, else "".
function firstSystemText(system) {
    if (Array.isArray(system)) return blockText(system[0]);
    if (typeof system === "string") return system;
    return "";
}

// Returns { thread: "main" } or { thread: "subagent", agentId } (agentId is null for an unknown subagent).
export function attributeRequest(req) {
    if (req && typeof req === "object" && attributionCache.has(req)) return attributionCache.get(req);
    let result;
    const raw = getHeader(req?.requestHeaders, AGENT_ID_HEADER);
    const agentId = typeof raw === "string" ? raw.trim() : "";
    if (agentId) {
        result = { thread: "subagent", agentId };
    } else if (hasSubagentBillingFlag(req)) {
        result = { thread: "subagent", agentId: null };
    } else {
        result = { thread: "main" };
    }
    if (req && typeof req === "object") attributionCache.set(req, result);
    return result;
}

// The filter value a request belongs to: FILTER_MAIN, FILTER_UNKNOWN or "agent:<id>".
export function filterValueOf(req) {
    const a = attributeRequest(req);
    if (a.thread === "main") return FILTER_MAIN;
    return a.agentId ? filterValueForAgent(a.agentId) : FILTER_UNKNOWN;
}

export function matchesAgentFilter(req, filterValue) {
    if (!filterValue || filterValue === FILTER_ALL) return true;
    return filterValueOf(req) === filterValue;
}

// Finds subagent spawns in a request body: Agent tool_use blocks joined to their tool_result
// by tool_use_id, where the result text names the agentId. Returns [{ agentId, toolUseId, subagentType, description }].
export function extractSpawns(req) {
    if (req && typeof req === "object" && spawnCache.has(req)) return spawnCache.get(req);
    let spawns = [];
    const body = req?.requestBody;
    if (typeof body === "string" && body.includes("agentId")) {
        const parsed = parseBody(body);
        if (parsed && Array.isArray(parsed.messages)) spawns = joinSpawns(parsed.messages);
    }
    if (req && typeof req === "object") spawnCache.set(req, spawns);
    return spawns;
}

function joinSpawns(messages) {
    const calls = new Map();
    const results = [];
    for (const msg of messages) {
        if (!msg || !Array.isArray(msg.content)) continue;
        for (const block of msg.content) collectSpawnBlock(block, calls, results);
    }
    const spawns = [];
    for (const result of results) {
        const spawn = spawnFromResult(result, calls);
        if (spawn) spawns.push(spawn);
    }
    return spawns;
}

// Sorts one content block: an Agent (or Task) tool_use goes into calls by id, a tool_result into results.
function collectSpawnBlock(block, calls, results) {
    if (!block || typeof block !== "object") return;
    if (block.type === "tool_use" && SPAWN_TOOL_NAMES.has(block.name) && block.id) {
        calls.set(block.id, block.input || {});
    } else if (block.type === "tool_result" && block.tool_use_id) {
        results.push(block);
    }
}

// The spawn for one tool_result, or null when it has no matching Agent call or no agentId in its text.
function spawnFromResult(result, calls) {
    const input = calls.get(result.tool_use_id);
    if (!input) return null;
    const match = AGENT_ID_IN_RESULT.exec(toolResultText(result.content));
    if (!match) return null;
    return {
        agentId: match[1],
        toolUseId: result.tool_use_id,
        subagentType: trimmedString(input.subagent_type),
        description: trimmedString(input.description),
    };
}

function toolResultText(content) {
    return Array.isArray(content) ? content.map(blockText).join("\n") : blockText(content);
}

function trimmedString(value) {
    return typeof value === "string" ? value.trim() : "";
}

export function subagentLabel(n, agentId, spawn) {
    if (spawn) {
        const type = spawn.subagentType || "Subagent";
        return spawn.description ? `#${n} ${type}: ${spawn.description}` : `#${n} ${type} ${agentId.slice(0, 8)}`;
    }
    return `#${n} Subagent ${agentId.slice(0, 8)}`;
}

// Builds the dropdown entries from the requests in the buffer:
// "All", "Main thread", one entry per subagent in start order (first request), then
// "Subagent (unknown)" when a request has the billing flag but no agent-id header.
// Each entry is { value, label, title }.
export function buildAgentEntries(requests) {
    const list = Array.isArray(requests) ? requests : [];
    const ordered = list
        .map((req, index) => ({ req, index, ms: Date.parse(req?.timestamp) }))
        .sort((a, b) => {
            const am = Number.isNaN(a.ms) ? 0 : a.ms;
            const bm = Number.isNaN(b.ms) ? 0 : b.ms;
            return am - bm || a.index - b.index;
        });

    const spawnByAgent = new Map();
    const agentOrder = [];
    let hasUnknown = false;
    for (const { req } of ordered) {
        for (const spawn of extractSpawns(req)) {
            if (!spawnByAgent.has(spawn.agentId)) spawnByAgent.set(spawn.agentId, spawn);
        }
        const a = attributeRequest(req);
        if (a.thread !== "subagent") continue;
        if (!a.agentId) { hasUnknown = true; continue; }
        if (!agentOrder.includes(a.agentId)) agentOrder.push(a.agentId);
    }

    const entries = [
        { value: FILTER_ALL, label: "All", title: "Every captured request and hook event" },
        { value: FILTER_MAIN, label: "Main thread", title: "The main agent's requests, with its prompt suggestions and title requests" },
    ];
    agentOrder.forEach((agentId, i) => {
        entries.push({
            value: filterValueForAgent(agentId),
            label: subagentLabel(i + 1, agentId, spawnByAgent.get(agentId)),
            title: agentId,
        });
    });
    if (hasUnknown) {
        entries.push({
            value: FILTER_UNKNOWN,
            label: "Subagent (unknown)",
            title: "Subagent requests (cc_is_subagent=true) without an x-claude-code-agent-id header",
        });
    }
    return entries;
}

// ---------- Shared with the Agent Timeline ----------

// A message call: POST to a path ending in /v1/messages (query string ignored).
// GET /v1/models and POST /v1/messages/count_tokens are not.
export function isMessageRequest(req) {
    const path = withoutTrailingSlashes((req?.path || "").split("?")[0]);
    return (req?.method || "").toUpperCase() === "POST" && path.endsWith("/v1/messages");
}

// The text without the "/" characters at its end (a plain loop, no regular expression).
function withoutTrailingSlashes(text) {
    let end = text.length;
    while (end > 0 && text[end - 1] === "/") end--;
    return text.slice(0, end);
}

// The Claude Code session a request belongs to: the X-Claude-Code-Session-Id header, else
// metadata.user_id in the body (a JSON string with session_id, or the older "..._session_<uuid>" form).
// Returns null when neither is there.
export function sessionIdOf(req) {
    const raw = getHeader(req?.requestHeaders, "x-claude-code-session-id");
    if (typeof raw === "string" && raw.trim()) return raw.trim();
    const body = req?.requestBody;
    if (typeof body !== "string" || !body.includes("user_id")) return null;
    const parsed = parseBody(body);
    const userId = parsed?.metadata ? parsed.metadata.user_id : null;
    if (userId && typeof userId === "object" && typeof userId.session_id === "string") return userId.session_id || null;
    if (typeof userId !== "string" || !userId) return null;
    const asJson = parseBody(userId);
    if (typeof asJson?.session_id === "string" && asJson.session_id) return asJson.session_id;
    const legacy = /_session_([A-Za-z0-9-]+)$/.exec(userId);
    return legacy ? legacy[1] : null;
}

// Side requests are requests the client makes next to the conversation: the prompt suggestion
// ("[SUGGESTION MODE:" in the last user message), the CLI's session title (a json_schema output
// with a "title" property), and anything from the Claude Desktop app itself (Electron User-Agent).
// The hint header x-claude-code-request-class: auxiliary marks a side request too, when it is sent.
export function isSideRequest(req) {
    return hasSideRequestHeader(req) || isSideRequestBody(req?.requestBody);
}

// The Electron User-Agent of the Desktop app, or the hint header x-claude-code-request-class: auxiliary.
function hasSideRequestHeader(req) {
    const headers = req?.requestHeaders;
    const ua = getHeader(headers, "user-agent");
    if (typeof ua === "string" && /\bElectron\//.test(ua)) return true;
    const cls = getHeader(headers, "x-claude-code-request-class");
    return typeof cls === "string" && cls.trim().toLowerCase() === "auxiliary";
}

// A CLI title request (json_schema with a "title" property) or a prompt suggestion.
function isSideRequestBody(body) {
    if (typeof body !== "string") return false;
    const mayBeSuggestion = body.includes("[SUGGESTION MODE:");
    const mayBeTitle = body.includes("json_schema");
    if (!mayBeSuggestion && !mayBeTitle) return false;
    const parsed = parseBody(body);
    if (!parsed) return false;
    if (mayBeTitle && isTitleSchema(parsed)) return true;
    return mayBeSuggestion && isSuggestion(parsed);
}

// True when the last user message starts with "[SUGGESTION MODE:".
function isSuggestion(parsed) {
    if (!Array.isArray(parsed.messages)) return false;
    const lastUser = [...parsed.messages].reverse().find(m => m?.role === "user");
    return Boolean(lastUser) && contentText(lastUser.content).trimStart().startsWith("[SUGGESTION MODE:");
}

function isTitleSchema(parsed) {
    const format = parsed.output_config?.format;
    if (!format || format.type !== "json_schema") return false;
    const props = format.schema?.properties;
    return !!(props && typeof props === "object" && Object.hasOwn(props, "title"));
}

function contentText(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map(block => {
        if (!block || typeof block !== "object") return blockText(block);
        if (block.type === "tool_result") return contentText(block.content);
        return blockText(block);
    }).join("\n");
}

// A subagent's report as seen by its parent: the hand-back <agent-message from="<id>"> and the
// <task-notification> with <task-id><id></task-id>. Both may show up with a "\~" after the "<"
// (seen in a paste), so the patterns accept that too.
const RETURN_AGENT_MESSAGE = /<\\?~?agent-message\b[^>]*?\bfrom=["']?([A-Za-z0-9_-]+)/g;
const RETURN_TASK_ID = /<\\?~?task-id>\s*([A-Za-z0-9_-]+)/g;

// Agent ids whose report is in this request body. Returns an array without duplicates, in order found.
export function extractReturns(req) {
    const cacheable = req && typeof req === "object";
    if (cacheable && returnCache.has(req)) return returnCache.get(req);
    const ids = returnsInBody(req?.requestBody);
    if (cacheable) returnCache.set(req, ids);
    return ids;
}

function returnsInBody(body) {
    const ids = [];
    if (typeof body !== "string" || !mayHoldReturn(body)) return ids;
    const parsed = parseBody(body);
    if (!parsed || !Array.isArray(parsed.messages)) return ids;
    for (const msg of parsed.messages) {
        if (msg) collectReturns(contentText(msg.content), ids);
    }
    return ids;
}

function mayHoldReturn(text) {
    return text.includes("agent-message") || text.includes("task-notification");
}

function collectReturns(text, ids) {
    if (text.includes("agent-message")) collectMatches(RETURN_AGENT_MESSAGE, text, ids);
    if (text.includes("task-notification")) collectMatches(RETURN_TASK_ID, text, ids);
}

function collectMatches(pattern, text, ids) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(text)) !== null) {
        if (!ids.includes(m[1])) ids.push(m[1]);
    }
}
