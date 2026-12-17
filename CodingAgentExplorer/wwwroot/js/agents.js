// Agent attribution and labels for the Conversation View's agent filter.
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
    if (block && typeof block.text === "string") return block.text;
    return "";
}

// True when the first system block (the billing line) has cc_is_subagent=true.
export function hasSubagentBillingFlag(req) {
    const body = req && req.requestBody;
    if (typeof body !== "string" || !body.includes("cc_is_subagent=true")) return false;
    const parsed = parseBody(body);
    if (!parsed) return false;
    const system = parsed.system;
    const first = Array.isArray(system) ? blockText(system[0]) : (typeof system === "string" ? system : "");
    return /(^|[\s;])cc_is_subagent=true(;|\s|$)/.test(first);
}

// Returns { thread: "main" } or { thread: "subagent", agentId } (agentId is null for an unknown subagent).
export function attributeRequest(req) {
    if (req && typeof req === "object" && attributionCache.has(req)) return attributionCache.get(req);
    let result;
    const raw = getHeader(req && req.requestHeaders, AGENT_ID_HEADER);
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
// by tool_use_id, where the result text names the agentId. Returns [{ agentId, subagentType, description }].
export function extractSpawns(req) {
    if (req && typeof req === "object" && spawnCache.has(req)) return spawnCache.get(req);
    let spawns = [];
    const body = req && req.requestBody;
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
        for (const block of msg.content) {
            if (!block || typeof block !== "object") continue;
            if (block.type === "tool_use" && SPAWN_TOOL_NAMES.has(block.name) && block.id) {
                calls.set(block.id, block.input || {});
            } else if (block.type === "tool_result" && block.tool_use_id) {
                results.push(block);
            }
        }
    }
    const spawns = [];
    for (const result of results) {
        const input = calls.get(result.tool_use_id);
        if (!input) continue;
        const text = Array.isArray(result.content)
            ? result.content.map(blockText).join("\n")
            : blockText(result.content);
        const match = AGENT_ID_IN_RESULT.exec(text);
        if (!match) continue;
        spawns.push({
            agentId: match[1],
            subagentType: typeof input.subagent_type === "string" ? input.subagent_type.trim() : "",
            description: typeof input.description === "string" ? input.description.trim() : "",
        });
    }
    return spawns;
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
        .map((req, index) => ({ req, index, ms: Date.parse(req && req.timestamp) }))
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
