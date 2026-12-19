// Agent Timeline page: the main agent as a vertical spine, each subagent as a branch from its spawn
// to its report, one row per session message request. The model is built in timeline-model.js;
// this file only draws it (HTML rows plus one SVG for lines and dots) and keeps it live.

import { FILTER_ALL } from "./agents.js";
import {
    OWNER_MAIN, agentShortName, buildTimeline, joinChipText, joinTooltip, spawnTooltip,
} from "./timeline-model.js";

const ROW_HEIGHT = 26;   // must match .tl-row height in timeline.css
const COL_WIDTH = 18;
const GRAPH_PAD = 10;
const DOT_RADIUS = 5;
const SVG_NS = "http://www.w3.org/2000/svg";

const connection = new signalR.HubConnectionBuilder()
    .withUrl("/hub")
    .withAutomaticReconnect()
    .build();

let requests = [];
let stickToBottom = true;

const scroller = document.getElementById("timelineScroll");
const container = document.getElementById("timeline");
const summary = document.getElementById("summary");
const emptyTemplate = document.getElementById("emptyTemplate");

connection.on("History", (history) => {
    requests = Array.isArray(history) ? history : [];
    render();
});

connection.on("NewRequest", (req) => {
    const idx = requests.findIndex(r => r.id === req.id);
    if (idx >= 0) requests[idx] = req;
    else requests.push(req);
    render();
});

connection.on("Cleared", () => {
    requests = [];
    stickToBottom = true;
    render();
});

document.getElementById("clearBtn").addEventListener("click", () => {
    connection.invoke("ClearAll").catch(err => console.error("Clear failed:", err));
});

// Follow new rows unless the user has scrolled up.
scroller.addEventListener("scroll", () => {
    stickToBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 40;
});

// The sample prompts' Copy buttons (one listener, so it also covers clones made after Clear).
container.addEventListener("click", (e) => {
    const btn = e.target.closest(".tl-sample-copy");
    if (btn) copySamplePrompt(btn);
});

// Show the empty state with the sample prompts at once, also when the hub cannot connect.
render();

try {
    await connection.start();
} catch (err) {
    console.error("SignalR connection error:", err);
}

// ---------- Rendering (full rebuild on each change; the buffer holds at most 1,000 requests) ----------

function render() {
    const model = buildTimeline(requests);
    updateSummary(model);
    if (model.rows.length === 0) {
        // Keep the cards in place while the page stays empty (count_tokens and side requests also
        // trigger a render), so a text selection or the "Copied!" feedback is not lost.
        if (!container.querySelector(":scope > .tl-empty")) container.replaceChildren(emptyState());
        return;
    }

    const agentByKey = new Map(model.agents.map(a => [a.key, a]));
    const dividerAt = new Map(model.dividers.map(d => [d.rowIndex, d]));
    const graphWidth = GRAPH_PAD * 2 + model.columns * COL_WIDTH;

    // Visual rows: a session divider above the first row of each session, then the request rows.
    const rowY = [];
    const items = [];
    let visual = 0;
    for (const row of model.rows) {
        const divider = dividerAt.get(row.index);
        if (divider) {
            items.push(buildDividerRow(divider, graphWidth));
            visual++;
        }
        rowY[row.index] = visual * ROW_HEIGHT + ROW_HEIGHT / 2;
        items.push(buildRequestRow(row, model, agentByKey, graphWidth));
        visual++;
    }

    const svg = buildGraph(model, agentByKey, rowY, graphWidth, visual * ROW_HEIGHT);
    const body = document.createElement("div");
    body.className = "tl-body";
    body.style.setProperty("--tl-graph-width", `${graphWidth}px`);
    body.append(...items, svg);
    container.replaceChildren(body);

    if (stickToBottom) {
        requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
    }
}

// The empty state: "Waiting for session requests..." and the sample prompt cards, cloned from the
// <template> in index.html (the prompt texts live there).
function emptyState() {
    return emptyTemplate.content.cloneNode(true);
}

// Copy a sample prompt. The Clipboard API needs a secure context (https, or http://localhost) and
// permission; without it, select the prompt text and ask the user to press Ctrl+C (Cmd+C on macOS).
async function copySamplePrompt(btn) {
    const card = btn.closest(".tl-sample");
    const pre = card.querySelector(".tl-sample-prompt");
    const status = card.querySelector("[aria-live]");
    try {
        if (!navigator.clipboard?.writeText) throw new Error("The clipboard is not available");
        await navigator.clipboard.writeText(pre.textContent.trim());
        showCopyFeedback(btn, status, "Copied!", true, 1500);
    } catch (err) {
        console.warn("Copy failed, selecting the prompt text instead:", err);
        selectText(pre);
        showCopyFeedback(btn, status, `Press ${isMac() ? "Cmd" : "Ctrl"}+C to copy`, false, 4000);
    }
}

function showCopyFeedback(btn, status, text, copied, ms) {
    clearTimeout(btn.resetTimer);
    btn.textContent = text;
    btn.classList.toggle("copied", copied);
    status.textContent = text;
    btn.resetTimer = setTimeout(() => {
        btn.textContent = "Copy prompt";
        btn.classList.remove("copied");
        status.textContent = "";
    }, ms);
}

function selectText(node) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = globalThis.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    node.focus({ preventScroll: true });
}

function isMac() {
    const platform = navigator.userAgentData?.platform ?? navigator.platform ?? "";
    return /mac/i.test(platform);
}

function updateSummary(model) {
    const r = model.rows.length;
    const a = model.agents.length;
    summary.textContent = `${r} ${r === 1 ? "request" : "requests"}, ${a} ${a === 1 ? "subagent" : "subagents"}`;
}

function buildDividerRow(divider, graphWidth) {
    const div = document.createElement("div");
    div.className = "tl-row tl-divider";
    div.title = `Session ${divider.sessionId}`;
    const time = el("span", "tl-time", formatTime(divider.timestamp));
    const space = el("span", "tl-graph-space");
    space.style.width = `${graphWidth}px`;
    const text = el("span", "tl-divider-text", `Session ${divider.sessionId.slice(0, 8)}`);
    div.append(time, space, text);
    return div;
}

function buildRequestRow(row, model, agentByKey, graphWidth) {
    const div = document.createElement("div");
    div.className = "tl-row";
    const time = el("span", "tl-time", formatTime(row.timestamp));
    const space = el("span", "tl-graph-space");
    space.style.width = `${graphWidth}px`;
    const text = el("span", "tl-text");

    const agent = row.owner === OWNER_MAIN ? null : agentByKey.get(row.owner);
    const owner = el("span", `tl-owner ${colorClass(row.column)}`, agent ? shortName(agent) : "Main");
    owner.title = agent ? agent.label : "Main agent";
    text.appendChild(owner);
    text.appendChild(el("span", "tl-model", row.model || "-"));

    // Spawn and join chips. An open branch (no report yet) has no join chip.
    for (const a of model.agents) {
        const parent = a.parentId === OWNER_MAIN ? null : (agentByKey.get(a.parentId) ?? null);
        if (a.startRowIndex === row.index) {
            text.appendChild(branchLink(a, a.label, "tl-chip tl-chip-start", spawnTooltip(a, parent)));
        }
        if (a.returnRowIndex === row.index) {
            text.appendChild(branchLink(a, joinChipText(a), "tl-chip tl-chip-join", joinTooltip(a, parent)));
        }
    }

    // The prompt where it changes, else the tools whose results came back (dimmed).
    if (row.promptShort) {
        const prompt = el("span", "tl-prompt", row.promptShort);
        prompt.title = row.promptLong;
        text.appendChild(prompt);
    } else if (row.toolNames.length) {
        text.appendChild(el("span", "tl-tools", `\u21b3 ${row.toolNames.join(", ")}`));
    }

    div.append(time, space, text);
    return div;
}

// A link to the Conversation View filtered to this agent, in a new tab.
function branchLink(agent, label, cls, tooltip) {
    const a = document.createElement("a");
    a.className = `${cls} ${colorClass(agent.column)}`;
    a.href = conversationUrl(agent);
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = label;
    a.title = tooltip;
    return a;
}

function buildGraph(model, agentByKey, rowY, width, height) {
    const svg = svgEl("svg", { class: "tl-graph", width, height, viewBox: `0 0 ${width} ${height}` });
    const rows = model.rows;

    // Main spine.
    svg.appendChild(svgEl("line", {
        class: `tl-line ${colorClass(0)}`,
        x1: columnX(0), y1: rowY[0], x2: columnX(0), y2: rowY[rows.length - 1],
    }));

    // Branches, drawn from the parent's column (column 0 for the main agent, the parent's for a nested agent).
    for (const agent of model.agents) appendBranch(svg, agent, agentByKey, rowY);

    // One dot per request.
    for (const row of rows) svg.appendChild(buildDot(row, agentByKey, rowY));
    return svg;
}

// The x of a graph column's center line.
function columnX(column) {
    return GRAPH_PAD + column * COL_WIDTH + COL_WIDTH / 2;
}

// One branch: the visible line and, on top, a wide transparent path for hover and click.
function appendBranch(svg, agent, agentByKey, rowY) {
    const parent = agent.parentId === OWNER_MAIN ? null : agentByKey.get(agent.parentId);
    const pc = parent ? parent.column : 0;
    const c = agent.column;
    const d = branchPath(agent, pc, rowY);
    const open = agent.returnRowIndex === null && agent.agentId !== null;
    svg.appendChild(svgEl("path", { class: `tl-line ${colorClass(c)}${open ? " tl-open" : ""}`, d }));

    const hit = svgEl("path", { class: "tl-hit", d });
    hit.appendChild(svgTitle(`${agent.label}\nClick to open in the Conversation View`));
    hit.addEventListener("click", () => openInNewTab(conversationUrl(agent)));
    svg.appendChild(hit);
}

// The SVG path of a branch: a curve out of the parent's column (pc) when the spawn is known, else a
// start in its own column; then down its column, and a curve back into the parent's when it reported back.
function branchPath(agent, pc, rowY) {
    const c = agent.column;
    const yStart = rowY[agent.startRowIndex];
    const yEnd = rowY[agent.endRowIndex];
    let d;
    if (agent.spawnRowIndex !== null) {
        d = `M ${columnX(pc)} ${yStart} C ${columnX(pc)} ${yStart + ROW_HEIGHT * 0.6} ${columnX(c)} ${yStart + ROW_HEIGHT * 0.4} ${columnX(c)} ${yStart + ROW_HEIGHT}`;
    } else {
        d = `M ${columnX(c)} ${yStart}`;
    }
    if (agent.returnRowIndex !== null) {
        d += ` L ${columnX(c)} ${yEnd - ROW_HEIGHT} C ${columnX(c)} ${yEnd - ROW_HEIGHT * 0.4} ${columnX(pc)} ${yEnd - ROW_HEIGHT * 0.6} ${columnX(pc)} ${yEnd}`;
    } else {
        d += ` L ${columnX(c)} ${yEnd}`;
    }
    return d;
}

// The dot of one request, with its hover box and click handlers.
function buildDot(row, agentByKey, rowY) {
    const dot = svgEl("circle", {
        class: `tl-dot ${colorClass(row.column)}${row.isError ? " tl-dot-error" : ""}`,
        cx: columnX(row.column), cy: rowY[row.index], r: DOT_RADIUS,
    });
    dot.appendChild(svgTitle(dotTooltip(row, agentByKey)));
    // Click: the Conversation View (All) at this request. Ctrl, Cmd or middle click: the HTTP Inspector.
    dot.addEventListener("click", (e) => openInNewTab(e.ctrlKey || e.metaKey ? inspectorUrl(row) : requestConversationUrl(row)));
    dot.addEventListener("mousedown", (e) => { if (e.button === 1) e.preventDefault(); }); // no autoscroll cursor
    dot.addEventListener("auxclick", (e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        openInNewTab(inspectorUrl(row));
    });
    return dot;
}

function dotTooltip(row, agentByKey) {
    const t = row.tokens;
    const totalIn = t.input + t.cacheWrite + t.cacheRead;
    const owner = row.owner === OWNER_MAIN ? "Main agent" : (agentByKey.get(row.owner)?.label ?? row.owner);
    const lines = [`${formatTime(row.timestamp)}  ${owner}`];
    if (row.promptLong) lines.push(`Prompt: ${row.promptLong}`);
    else if (row.toolNames.length) lines.push(`Tool results: ${row.toolNames.join(", ")}`);
    lines.push(
        `Model: ${row.model || "-"}`,
        `In: ${formatTokens(totalIn)} tok (new ${formatTokens(t.input)}, cache write ${formatTokens(t.cacheWrite)}, cache read ${formatTokens(t.cacheRead)})`,
        `Out: ${formatTokens(t.output)} tok`,
        `Status: ${row.status ?? "-"}${row.isError ? " (error)" : ""}`,
        "Click: open in the Conversation View",
        "Ctrl+click: open in the HTTP Inspector",
    );
    return lines.join("\n");
}

// ---------- Helpers ----------

function conversationUrl(agent) {
    return `/conversation/index.html?agent=${encodeURIComponent(agent.filterValue)}`;
}

// The Conversation View under "All", scrolled to this request (#req-<id>, see conversation.js).
function requestConversationUrl(row) {
    return `/conversation/index.html?agent=${encodeURIComponent(FILTER_ALL)}#req-${encodeURIComponent(row.id)}`;
}

function inspectorUrl(row) {
    return `/inspector/index.html?id=${encodeURIComponent(row.id)}`;
}

function openInNewTab(url) {
    window.open(url, "_blank", "noopener");
}

function shortName(agent) {
    return agentShortName(agent);
}

// Column 0 (the spine) has its own color; branch columns cycle through three theme colors.
function colorClass(column) {
    return column === 0 ? "tl-c0" : `tl-c${((column - 1) % 3) + 1}`;
}

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function svgEl(tag, attrs) {
    const e = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
}

function svgTitle(text) {
    const t = document.createElementNS(SVG_NS, "title");
    t.textContent = text;
    return t;
}

function formatTime(ts) {
    if (!ts) return "-";
    return new Date(ts).toLocaleTimeString("en-US", { hour12: false });
}

function formatTokens(n) {
    if (n == null) return "-";
    return n.toLocaleString();
}
