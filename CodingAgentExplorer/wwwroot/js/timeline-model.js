// Data model for the Agent Timeline page (wwwroot/timeline/). Pure logic: no DOM and no SignalR,
// so it can be tested with Node (scripts/test-timeline.mjs).
//
// buildTimeline(requests) turns the captured requests into:
//   - rows: one per session message request (count_tokens, other non-message requests, side requests
//     and requests without a session id are left out), sorted by timestamp, then buffer order;
//   - agents: one per subagent, with the row it was spawned in, its first and last request, the row in
//     which its parent got the report, its request count and its graph column;
//   - dividers: the first row of each session id (several sessions are merged onto one main spine).
//
// Each row also carries a prompt snippet (promptOf): the last text the agent was given in that
// request, shown only on the first row of an agent where it changes, else the names of the tools
// whose results the request carries.
//
// Attribution and labels come from agents.js, so the timeline and the Conversation View's agent
// dropdown always agree.

import {
    FILTER_UNKNOWN, attributeRequest, buildAgentEntries, extractReturns, extractSpawns,
    filterValueForAgent, isMessageRequest, isSideRequest, sessionIdOf,
} from "./agents.js";

export const OWNER_MAIN = "main";
export const OWNER_UNKNOWN = "unknown";

// True for a request the timeline shows as a row.
export function isTimelineRequest(req) {
    return isMessageRequest(req) && !isSideRequest(req) && sessionIdOf(req) !== null;
}

function ownerOf(req) {
    const a = attributeRequest(req);
    if (a.thread === "main") return OWNER_MAIN;
    return a.agentId || OWNER_UNKNOWN;
}

function num(n) {
    return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

// True when the response (plain body or SSE event data) contains the text, such as a tool_use id.
export function responseContains(req, text) {
    if (!req || !text) return false;
    if (typeof req.responseBody === "string" && req.responseBody.includes(text)) return true;
    if (Array.isArray(req.sseEvents)) {
        for (const evt of req.sseEvents) {
            if (evt && typeof evt.data === "string" && evt.data.includes(text)) return true;
        }
    }
    return false;
}

export function buildTimeline(requests) {
    const list = Array.isArray(requests) ? requests : [];

    // Labels and numbers exactly as in the Conversation View's dropdown (same input: all message calls).
    const entries = buildAgentEntries(list.filter(isMessageRequest));
    const entryByValue = new Map();
    let agentNumber = 0;
    for (const e of entries) {
        if (e.value.startsWith("agent:")) entryByValue.set(e.value, { ...e, n: ++agentNumber });
        else if (e.value === FILTER_UNKNOWN) entryByValue.set(e.value, { ...e, n: null });
    }

    const ordered = list
        .map((req, index) => ({ req, index, ms: Date.parse(req && req.timestamp) }))
        .filter(item => isTimelineRequest(item.req))
        .sort((a, b) => {
            const am = Number.isNaN(a.ms) ? 0 : a.ms;
            const bm = Number.isNaN(b.ms) ? 0 : b.ms;
            return am - bm || a.index - b.index;
        });

    const rows = ordered.map(({ req }, i) => {
        const status = typeof req.statusCode === "number" ? req.statusCode : null;
        return {
            index: i,
            id: req.id,
            timestamp: req.timestamp,
            model: req.model || null,
            status,
            isError: !!req.error || (status !== null && status >= 400),
            tokens: {
                input: num(req.inputTokens),
                output: num(req.outputTokens),
                cacheWrite: num(req.cacheCreationInputTokens),
                cacheRead: num(req.cacheReadInputTokens),
            },
            owner: ownerOf(req),
            sessionId: sessionIdOf(req),
            column: 0,
            promptShort: null, // first PROMPT_SHORT_LENGTH characters, set only where the text changes
            promptLong: null,  // first PROMPT_LONG_LENGTH characters, for the hover box
            toolNames: [],     // tools whose results the last user message carries (shown when no text)
        };
    });
    const reqAt = (i) => ordered[i].req;

    // Prompt snippets: the text only on an agent's first row with that text.
    const lastTextByOwner = new Map();
    rows.forEach((row, i) => {
        const p = promptOf(reqAt(i));
        row.toolNames = p.toolNames;
        if (p.text === null || lastTextByOwner.get(row.owner) === p.text) return;
        lastTextByOwner.set(row.owner, p.text);
        row.promptShort = truncateAtWord(p.text, PROMPT_SHORT_LENGTH);
        row.promptLong = truncateAtWord(p.text, PROMPT_LONG_LENGTH);
    });

    // Where each subagent was spawned: the first row whose body carries the Agent tool_result.
    const spawnInfo = new Map();
    rows.forEach((row, i) => {
        for (const spawn of extractSpawns(reqAt(i))) {
            if (!spawnInfo.has(spawn.agentId)) {
                spawnInfo.set(spawn.agentId, { toolUseId: spawn.toolUseId, resultRowIndex: i, parentId: row.owner });
            }
        }
    });

    // One agent per subagent owner, in order of first request.
    const agentByKey = new Map();
    const agents = [];
    rows.forEach((row, i) => {
        if (row.owner === OWNER_MAIN) return;
        let agent = agentByKey.get(row.owner);
        if (!agent) {
            const isUnknown = row.owner === OWNER_UNKNOWN;
            const filterValue = isUnknown ? FILTER_UNKNOWN : filterValueForAgent(row.owner);
            const entry = entryByValue.get(filterValue);
            agent = {
                key: row.owner,
                agentId: isUnknown ? null : row.owner,
                n: entry ? entry.n : null,
                label: entry ? entry.label : (isUnknown ? "Subagent (unknown)" : row.owner),
                filterValue,
                parentId: OWNER_MAIN,
                spawnRowIndex: null,
                firstRowIndex: i,
                lastRowIndex: i,
                returnRowIndex: null,
                requestCount: 0,
                column: null,
                startRowIndex: null, // where the branch line starts and ends (set with the column)
                endRowIndex: null,
            };
            agentByKey.set(row.owner, agent);
            agents.push(agent);
        }
        agent.lastRowIndex = i;
        agent.requestCount++;
    });

    for (const agent of agents) {
        if (!agent.agentId) continue;
        const info = spawnInfo.get(agent.agentId);
        if (!info) continue; // spawn not in the buffer: parent main, branch starts at the first request
        agent.parentId = info.parentId === agent.key ? OWNER_MAIN : info.parentId;
        agent.spawnRowIndex = findSpawnRow(rows, reqAt, agent, info);
        agent.returnRowIndex = findReturnRow(rows, reqAt, agent);
    }
    allocateColumns(agents, rows.length);
    for (const row of rows) {
        if (row.owner !== OWNER_MAIN) row.column = agentByKey.get(row.owner).column;
    }

    const dividers = [];
    const seenSessions = new Set();
    for (const row of rows) {
        if (row.sessionId === null || seenSessions.has(row.sessionId)) continue;
        seenSessions.add(row.sessionId);
        dividers.push({ rowIndex: row.index, sessionId: row.sessionId, timestamp: row.timestamp });
    }

    const columns = agents.reduce((max, a) => Math.max(max, a.column + 1), 1);
    return { rows, agents, dividers, columns };
}

// The parent's row whose response contains the Agent tool_use id; else the parent's last row before
// the request that carries the tool_result (and before the subagent's first request).
function findSpawnRow(rows, reqAt, agent, info) {
    for (let i = agent.firstRowIndex - 1; i >= 0; i--) {
        if (rows[i].owner === agent.parentId && responseContains(reqAt(i), info.toolUseId)) return i;
    }
    const limit = Math.min(info.resultRowIndex, agent.firstRowIndex);
    for (let i = limit - 1; i >= 0; i--) {
        if (rows[i].owner === agent.parentId) return i;
    }
    return null;
}

// The parent's first row after the subagent's last request that carries its report.
function findReturnRow(rows, reqAt, agent) {
    for (let i = agent.lastRowIndex + 1; i < rows.length; i++) {
        if (rows[i].owner === agent.parentId && extractReturns(reqAt(i)).includes(agent.agentId)) return i;
    }
    return null;
}

// Column 0 is the main spine. Each agent takes the lowest column (1 and up) that is free from its
// start (spawn row, else first request) to its end (return row; an open branch runs to the last row;
// "Subagent (unknown)" ends at its last request). Finished columns are reused, as in a git graph.
// A nested agent lies inside its parent's span, so it never gets the parent's column.
function allocateColumns(agents, rowCount) {
    const spans = agents.map(agent => ({
        agent,
        start: agent.spawnRowIndex ?? agent.firstRowIndex,
        end: agent.returnRowIndex ?? (agent.agentId ? rowCount - 1 : agent.lastRowIndex),
    }));
    spans.sort((a, b) => a.start - b.start || (a.agent.n ?? Infinity) - (b.agent.n ?? Infinity));
    const taken = []; // column -> list of spans
    for (const span of spans) {
        let column = 1;
        while (taken[column] && taken[column].some(t => t.start <= span.end && span.start <= t.end)) column++;
        (taken[column] ||= []).push(span);
        span.agent.column = column;
        span.agent.startRowIndex = span.start;
        span.agent.endRowIndex = span.end;
    }
}

// ---------- Chip text and tooltips ----------

// "#3", or "Subagent (unknown)" when the agent has no number.
export function agentShortName(agent) {
    return agent && agent.n ? `#${agent.n}` : "Subagent (unknown)";
}

function pluralRequests(n) {
    return `${n} ${n === 1 ? "request" : "requests"}`;
}

// Who the agent's parent is, in a sentence: "the main agent" or "#2".
function parentPhrase(parent) {
    return parent ? agentShortName(parent) : "the main agent";
}

// The join chip: "#1 reported back (2 requests)".
export function joinChipText(agent) {
    return `${agentShortName(agent)} reported back (${pluralRequests(agent.requestCount)})`;
}

// The join chip's hover box. parent is the parent agent, or null for the main agent.
// Counts only the requests in the buffer: the timeline shows what is there now (clear, run, explore).
export function joinTooltip(agent, parent) {
    const n = agent.requestCount;
    const made = n === 1 ? "Made 1 API request." : `Made ${n} API requests.`;
    return [
        agent.label,
        `Finished and reported back to ${parentPhrase(parent)} in this request.`,
        made,
        clickLine(agent),
    ].join("\n");
}

// The spawn chip's hover box. When the spawn is not in the buffer, the chip sits on the agent's
// first request in the buffer and the "Started by" line is left out.
export function spawnTooltip(agent, parent) {
    const lines = [agent.label];
    if (agent.spawnRowIndex !== null) lines.push(`Started by ${parentPhrase(parent)} in this request.`);
    lines.push(clickLine(agent));
    return lines.join("\n");
}

function clickLine(agent) {
    return `Click: open in the Conversation View, filtered to ${agentShortName(agent)}`;
}

// ---------- Prompt snippets ----------

export const PROMPT_SHORT_LENGTH = 60;
export const PROMPT_LONG_LENGTH = 300;

// Harness text in a user message that is not what the agent was given to do. Whole elements removed
// from a text block (tag and content); unclosed or self-contained forms are handled in stripHarness.
const HARNESS_ELEMENTS = [
    "system-reminder", "local-command-caveat", "local-command-stdout", "local-command-stderr",
    "command-message", "bash-stdout", "bash-stderr",
];
// Wrappers whose content is what the user typed (a slash command and its arguments, a ! command).
const HARNESS_WRAPPERS = ["command-name", "command-args", "bash-input"];
// A text block that holds one of these is dropped whole (a subagent's report as the parent sees it).
const HARNESS_BLOCK_MARKERS = [
    /<\\?~?agent-message\b/, /<\\?~?task-notification>/, /^\s*\[SYSTEM NOTIFICATION - NOT USER INPUT\]/,
];
// A text block that is only one of these is dropped.
const HARNESS_WHOLE_TEXT = /^\[Request interrupted by user( for tool use)?\]$/;

const promptCache = new WeakMap();

// The last text the agent was given in this request: the text blocks of the last user message,
// without harness text, whitespace collapsed (text null when none is left). When that message
// carries tool results, toolNames lists the matching tool_use names from the assistant message
// before it, without duplicates, in order.
export function promptOf(req) {
    if (req && typeof req === "object" && promptCache.has(req)) return promptCache.get(req);
    const result = computePrompt(req);
    if (req && typeof req === "object") promptCache.set(req, result);
    return result;
}

function computePrompt(req) {
    const none = { text: null, toolNames: [] };
    const body = req && typeof req.requestBody === "string" ? req.requestBody : null;
    if (!body) return none;
    let parsed;
    try { parsed = JSON.parse(body); } catch { return none; }
    const messages = parsed && Array.isArray(parsed.messages) ? parsed.messages : null;
    if (!messages) return none;

    let userIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && messages[i].role === "user") { userIndex = i; break; }
    }
    if (userIndex < 0) return none;
    const content = messages[userIndex].content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : (Array.isArray(content) ? content : []);

    const texts = [];
    const resultIds = [];
    for (const block of blocks) {
        if (typeof block === "string") { pushText(texts, block); continue; }
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string") pushText(texts, block.text);
        else if (block.type === "tool_result" && typeof block.tool_use_id === "string") resultIds.push(block.tool_use_id);
    }
    const text = texts.length ? texts.join(" ") : null;

    const toolNames = [];
    if (resultIds.length) {
        let assistant = null;
        for (let i = userIndex - 1; i >= 0; i--) {
            if (messages[i] && messages[i].role === "assistant") { assistant = messages[i]; break; }
        }
        const names = new Map();
        if (assistant && Array.isArray(assistant.content)) {
            for (const b of assistant.content) {
                if (b && b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") names.set(b.id, b.name);
            }
        }
        for (const id of resultIds) {
            const name = names.get(id);
            if (name && !toolNames.includes(name)) toolNames.push(name);
        }
    }
    return { text, toolNames };
}

function pushText(texts, raw) {
    const cleaned = stripHarness(raw);
    if (cleaned) texts.push(cleaned);
}

// Removes harness-injected text from one text block. Returns "" when nothing the agent was asked
// to do is left.
export function stripHarness(raw) {
    if (typeof raw !== "string") return "";
    if (HARNESS_BLOCK_MARKERS.some(re => re.test(raw))) return "";
    let text = raw;
    for (const tag of HARNESS_ELEMENTS) {
        text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "g"), " ");
        // An opening tag that is never closed: everything from it to the end is harness text.
        text = text.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`), " ");
    }
    for (const tag of HARNESS_WRAPPERS) {
        text = text.replace(new RegExp(`</?${tag}\\b[^>]*>`, "g"), " ");
    }
    text = text.replace(/\s+/g, " ").trim();
    if (HARNESS_WHOLE_TEXT.test(text)) return "";
    return text;
}

// The first max characters, cut at the last space when there is one in the second half, plus "\u2026".
export function truncateAtWord(text, max) {
    if (typeof text !== "string") return null;
    if (text.length <= max) return text;
    let cut = text.slice(0, max);
    const space = cut.lastIndexOf(" ");
    if (space >= max / 2) cut = cut.slice(0, space);
    return `${cut.trimEnd()}\u2026`;
}
