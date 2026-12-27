// Cost page: where the tokens of one session in the buffer went, and why. This file keeps the page
// live over SignalR, handles the session dropdown and renders the panels. The numbers come from
// cost-model.js (pure, tested with Node).
// The figures have (i) tooltips (TIPS below).

import { breakdownOf, describeCaching, describePay, listSessions, placeResetLabels, summarizeSession } from "./cost-model.js";

const connection = new signalR.HubConnectionBuilder()
    .withUrl("/hub")
    .withAutomaticReconnect()
    .build();

let requests = [];
let selectedSession = null;  // null: follow the latest session
let renderPending = false;

const summary = document.getElementById("summary");
const emptyState = document.getElementById("emptyState");
const panels = document.getElementById("panels");
const sessionFilter = document.getElementById("sessionFilter");
const sessionSelect = document.getElementById("sessionSelect");
const tokensBody = document.getElementById("tokensBody");
const requestBody = document.getElementById("requestBody");
const promptsBody = document.getElementById("promptsBody");
const contextBody = document.getElementById("contextBody");

connection.on("History", (history) => {
    requests = Array.isArray(history) ? history : [];
    scheduleRender();
});

connection.on("NewRequest", (req) => {
    const idx = requests.findIndex(r => r.id === req.id);
    if (idx >= 0) requests[idx] = req;
    else requests.push(req);
    scheduleRender();
});

connection.on("Cleared", () => {
    requests = [];
    selectedSession = null;
    scheduleRender();
});

document.getElementById("clearBtn").addEventListener("click", () => {
    connection.invoke("ClearAll").catch(err => console.error("Clear failed:", err));
});

sessionSelect.addEventListener("change", () => {
    const sessions = listSessions(requests);
    const last = sessions.at(-1);
    // Picking the latest session means "follow the latest" again.
    selectedSession = last && sessionSelect.value === last.id ? null : sessionSelect.value;
    render();
});

try {
    await connection.start();
} catch (err) {
    console.error("SignalR connection error:", err);
}

// Several messages can arrive at once (History, then a burst of NewRequest); render once per frame.
function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
        renderPending = false;
        render();
    });
}

// ---------- Rendering ----------

function render() {
    const sessions = listSessions(requests);
    if (selectedSession && !sessions.some(s => s.id === selectedSession)) selectedSession = null;
    const current = selectedSession
        ? sessions.find(s => s.id === selectedSession)
        : sessions.at(-1);

    renderSessionFilter(sessions, current);

    if (!current) {
        summary.textContent = "0 requests";
        emptyState.hidden = false;
        panels.hidden = true;
        return;
    }

    summary.textContent = plural(current.requests.length, "request");
    emptyState.hidden = true;
    panels.hidden = false;
    const s = summarizeSession(current);
    // The figures are replaced below, but the headings stay, so an open heading tooltip can stay too.
    if (!tipFor?.closest("h2")) hideTip();
    renderTokensPanel(s);
    renderRequestPanel(s, current.id);
    renderPromptsPanel(s);
    renderContextPanel(s.context);
}

// The dropdown appears only when the buffer holds more than one session. The options are updated in
// place, keyed by session id, so an open list does not close or jump while requests arrive.
function renderSessionFilter(sessions, current) {
    const show = sessions.length > 1;
    sessionFilter.hidden = !show;
    const wanted = show ? sessions : [];
    const keep = new Set(wanted.map(s => s.id));
    const existing = new Map();
    for (const opt of [...sessionSelect.options]) {
        if (keep.has(opt.value)) existing.set(opt.value, opt);
        else opt.remove();
    }
    wanted.forEach((s, i) => {
        let opt = existing.get(s.id);
        if (!opt) {
            opt = document.createElement("option");
            opt.value = s.id;
            opt.title = `Session ${s.id}`;
        }
        const label = sessionLabel(s, i === wanted.length - 1);
        if (opt.textContent !== label) opt.textContent = label;
        if (sessionSelect.options[i] !== opt) sessionSelect.insertBefore(opt, sessionSelect.options[i] ?? null);
    });
    if (show && current && sessionSelect.value !== current.id) sessionSelect.value = current.id;
}

// "14:03:12, 3f2a1b4c (12 requests, latest)"
function sessionLabel(s, isLatest) {
    const latest = isLatest ? ", latest" : "";
    return `${formatTime(s.firstTimestamp)}, ${s.id.slice(0, 8)} (${plural(s.requests.length, "request")}${latest})`;
}

function formatTime(ts) {
    const t = ts ? Date.parse(ts) : Number.NaN;
    if (Number.isNaN(t)) return "-";
    return new Date(t).toLocaleTimeString("en-US", { hour12: false });
}

function plural(n, word) {
    return `${fmt(n)} ${n === 1 ? word : word + "s"}`;
}

function fmt(n) {
    return n.toLocaleString("en-US");
}

function percent(p) {
    if (p === null) return "-";
    if (p > 0 && p < 1) return "<1%";
    if (p > 99 && p < 100) return ">99%";
    return `${Math.round(p)}%`;
}

// ---------- Shared by the panels ----------

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
}

function svg(tag, attrs = {}, text) {
    const e = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    if (text !== undefined) e.textContent = text;
    return e;
}

// The tooltip texts. Plain words: what the number means and why it matters.
const TIPS = {
    scope: "Each request resends the whole conversation, so these totals count the same history many times.",
    requests: "One prompt can result in several API requests, one per round of tool use, plus those its subagents make.",
    cacheHit: "The share of everything sent that was read from the cache. High is good: the repeated part is cheap and fast.",
    totalInput: "Everything sent to the model, over all requests. It grows fast because each request resends the whole conversation.",
    cacheRead: "Input stored by an earlier request. The model still reads it, but it costs a small fraction of normal input.",
    cacheWrite: "New input stored so that later requests can reuse it. It costs a bit more than normal input and pays off when read back.",
    uncached: "The small part of each request that is not cached. It is usually tiny.",
    output: "Everything the model wrote back: answers, tool calls and thinking. It costs about five times as much as normal input.",
    thinkingReported: "The part of the output the model spent reasoning before it answered. It is already counted in the output.",
    thinkingUnknown: "The API did not report how much of the output was thinking. Any thinking is already counted in the output.",
    caching: "Cached input costs much less than normal input. This compares the session with the same requests sent without a cache.",
    breakdown: "Where the tokens of this session went. Sending is almost always the largest part, because every request resends the conversation.",
    diagram: "One request: the start is read from the cache, the new part is stored for the next request, and the model reads it all.",
    breakpoint: "A mark in the request. The API caches everything before it, so the next request can read that part back.",
    prompts: "Each prompt you typed, with all the requests it caused, subagents included. Sent is all the input of those requests.",
    pay: "What it costs, counted in tokens at the normal input price of the request's model. Cache reads count for a small fraction, cache writes a bit more than normal, and output (thinking included) several times as much. Not money.",
};

// A small (i) button that shows a tooltip on hover and keyboard focus.
function info(text) {
    const b = el("button", "cost-info", "i");
    b.type = "button";
    b.dataset.tip = text;
    b.setAttribute("aria-label", text);
    return b;
}

// ---------- Tooltips ----------

// One floating tooltip for every element with data-tip, kept inside the window.
const tip = el("div", "cost-tip");
tip.setAttribute("role", "tooltip");
tip.hidden = true;
document.body.append(tip);
let tipFor = null;

function showTip(target) {
    tipFor = target;
    tip.textContent = target.dataset.tip;
    tip.hidden = false;
    const r = target.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8));
    const below = r.bottom + 8;
    const top = below + h > window.innerHeight - 8 ? Math.max(8, r.top - h - 8) : below;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
}

function hideTip() {
    tipFor = null;
    tip.hidden = true;
}

document.addEventListener("mouseover", (e) => {
    const t = e.target.closest?.("[data-tip]");
    if (t && t !== tipFor) showTip(t);
    else if (!t && tipFor && document.activeElement !== tipFor) hideTip();
});
document.addEventListener("focusin", (e) => {
    const t = e.target.closest?.("[data-tip]");
    if (t) showTip(t);
});
document.addEventListener("focusout", hideTip);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
document.querySelector("main")?.addEventListener("scroll", hideTip, { passive: true });

// The panel headings are in the page; their (i) buttons are added here, where the texts are.
document.getElementById("requestTitle").append(" ", info(TIPS.diagram));
document.getElementById("promptsTitle").append(" ", info(TIPS.prompts));

// ---------- Where did my tokens go? ----------

function renderTokensPanel(s) {
    const parts = [renderScope(s), renderSummaryCard(s)];
    const caching = renderCaching(s);
    if (caching) parts.push(caching);
    parts.push(renderBreakdown(s), renderNotes(s));
    tokensBody.replaceChildren(...parts);
}

function renderScope(s) {
    const p = el("p", "cost-scope");
    p.append(`Totals over all ${plural(s.requests, "request")} in this session. `, info(TIPS.scope));
    return p;
}

// One labelled number in the summary card. sub is an optional second line.
function stat(label, value, { tip: tipText, sub, kind } = {}) {
    const box = el("div", kind ? `cost-stat cost-stat-${kind}` : "cost-stat");
    const head = el("div", "cost-stat-label", label);
    if (tipText) head.append(" ", info(tipText));
    box.append(head, el("div", "cost-stat-value", value));
    if (sub) box.append(el("div", "cost-stat-sub", sub));
    return box;
}

function renderSummaryCard(s) {
    const card = el("div", "cost-card");

    const general = el("div", "cost-stat-group");
    general.append(
        stat("Requests", fmt(s.requests), { tip: TIPS.requests }),
        stat("Cache hit", percent(s.cacheHitPercent), { tip: TIPS.cacheHit }),
    );

    const input = el("div", "cost-stat-group");
    input.append(
        stat("Total input", fmt(s.totalInput), { tip: TIPS.totalInput, kind: "strong" }),
        stat("Cache read", fmt(s.cacheRead), { tip: TIPS.cacheRead }),
        stat("Cache write", fmt(s.cacheWrite), { tip: TIPS.cacheWrite }),
        stat("Input (uncached)", fmt(s.input), { tip: TIPS.uncached, kind: "minor" }),
    );

    const out = el("div", "cost-stat-group");
    out.append(
        stat("Output", fmt(s.output), { tip: TIPS.output, kind: "strong" }),
        thinkingStat(s),
    );

    card.append(
        groupWithTitle("Session", general),
        groupWithTitle("What we send", input),
        groupWithTitle("What we get back", out),
    );
    return card;
}

function groupWithTitle(title, group) {
    const wrap = el("div", "cost-group");
    wrap.append(el("h3", "cost-group-title", title), group);
    return wrap;
}

function thinkingStat(s) {
    if (!s.thinking) return stat("Thinking", "included in output", { tip: TIPS.thinkingUnknown });
    const counted = s.requests - s.withoutUsage;
    const sub = s.thinking.reportedIn < counted ? `reported in ${s.thinking.reportedIn} of ${counted} requests` : "part of output";
    return stat("Thinking", fmt(s.thinking.tokens), { tip: TIPS.thinkingReported, sub });
}

// What caching did, as a percentage of the same requests sent without a cache.
function renderCaching(s) {
    const text = describeCaching(s.caching);
    if (!text) return null;
    const box = el("div", "cost-caching");
    const line = el("p", "cost-caching-line");
    line.append(el("strong", null, text.headline), " ", info(TIPS.caching));
    box.append(line);
    return box;
}

// The breakdown bar: what we send, thinking, what we get back.
function renderBreakdown(s) {
    const parts = breakdownOf(s);
    const wrap = el("div", "cost-section");
    const title = el("h3", "cost-group-title", "Three things use tokens");
    title.append(" ", info(TIPS.breakdown));
    wrap.append(title);

    const bar = el("div", "cost-bar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", parts.map(partText).join(", "));
    for (const part of parts) {
        if (!part.tokens) continue;
        const seg = el("div", `cost-bar-seg cost-seg-${part.key}`);
        seg.style.flexGrow = String(part.tokens);
        bar.append(seg);
    }

    const legend = el("ul", "cost-legend");
    for (const part of parts) {
        const item = el("li", "cost-legend-item");
        item.append(el("span", `cost-swatch cost-seg-${part.key}`), el("span", null, partText(part)));
        legend.append(item);
    }
    wrap.append(bar, legend);
    return wrap;
}

function partText(part) {
    if (part.tokens === null) {
        return part.key === "thinking" ? `${part.label}: included in what we get back` : `${part.label}: unknown`;
    }
    return `${part.label}: ${fmt(part.tokens)} (${percent(part.percent)})`;
}

// ---------- One request up close ----------

let selectedRowId = null;   // the request shown in the diagram; null: the session's largest request
let diagramSessionId = null;

function selectedRowIndex(s) {
    if (selectedRowId !== null) {
        const i = s.rows.findIndex(r => r.id === selectedRowId);
        if (i >= 0) return i;
        selectedRowId = null;
    }
    return s.largestRowIndex;
}

function agentText(row) {
    if (row.agent === "main") return "main thread";
    return row.agentNumber ? `subagent #${row.agentNumber}` : "subagent";
}

function renderRequestPanel(s, sessionId) {
    if (sessionId !== diagramSessionId) {
        diagramSessionId = sessionId;
        selectedRowId = null;
    }
    const index = selectedRowIndex(s);
    if (index < 0) {
        requestBody.replaceChildren(el("p", "cost-placeholder", "No request with usage in this session yet."));
        return;
    }
    const row = s.rows[index];

    const picker = el("div", "cost-picker");
    const prev = el("button", "cost-picker-btn", "\u25C0");
    prev.type = "button";
    prev.setAttribute("aria-label", "Previous request");
    prev.disabled = index === 0;
    prev.addEventListener("click", () => { selectedRowId = s.rows[index - 1].id; render(); focusPicker(".cost-picker-prev"); });
    prev.classList.add("cost-picker-prev");
    const next = el("button", "cost-picker-btn cost-picker-next", "\u25B6");
    next.type = "button";
    next.setAttribute("aria-label", "Next request");
    next.disabled = index === s.rows.length - 1;
    next.addEventListener("click", () => { selectedRowId = s.rows[index + 1].id; render(); focusPicker(".cost-picker-next"); });
    const label = el("span", "cost-picker-label");
    label.setAttribute("aria-live", "polite");
    label.textContent = `Request ${row.number} of ${s.requests} · ${agentText(row)} · ${formatTime(row.timestamp)}`;
    picker.append(prev, label, next);
    if (index === s.largestRowIndex) {
        picker.append(el("span", "cost-picker-tag", "largest in this session"));
    } else {
        const largest = el("button", "cost-picker-link", "Show the largest");
        largest.type = "button";
        largest.addEventListener("click", () => { selectedRowId = null; render(); focusPicker(".cost-picker-label"); });
        picker.append(largest);
    }
    requestBody.replaceChildren(picker, requestFlow(row), payLine(row), breakpointBar(row));
}

// "Sent 51,923 · You pay for 10,862 · 4.8x cheaper"
function payLine(row) {
    const d = describePay(row);
    const p = el("p", "cost-pay-line");
    p.append(`Sent ${fmt(d.sent)} · You pay for `, el("strong", null, payText(d.pay)));
    if (d.comparison) p.append(` · ${d.comparison}`);
    p.append(" ", info(TIPS.pay));
    return p;
}

// A "You pay for" number, or a dash when the model's price is unknown.
function payText(pay) {
    return pay === null ? "-" : fmt(Math.round(pay));
}

// Keep keyboard focus on the picker after it is rebuilt.
function focusPicker(selector) {
    const target = requestBody.querySelector(selector);
    if (target && !target.disabled && target.focus) target.focus();
    else requestBody.querySelector(".cost-picker-btn:not(:disabled)")?.focus();
}

// The flow: Claude Code -> Anthropic API (with the cache) -> Model, and the output coming back.
function requestFlow(row) {
    const box = (x, y, w, h, cls) => svg("rect", { x, y, width: w, height: h, rx: 8, class: cls });
    const text = (x, y, value, cls, anchor = "middle") => svg("text", { x, y, class: cls, "text-anchor": anchor }, value);
    const g = svg("svg", { viewBox: "0 0 860 250", class: "cost-flow", role: "img" });
    g.setAttribute("aria-label",
        `Claude Code sends ${fmt(row.totalInput)} tokens. In the API, ${fmt(row.cacheRead)} are read from the cache, ${fmt(row.cacheWrite)} are written to the cache and ${fmt(row.input)} are uncached. The model reads all ${fmt(row.totalInput)} tokens and sends back ${fmt(row.output)} output tokens.`);

    const defs = svg("defs");
    const marker = svg("marker", { id: "costArrow", viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: "auto-start-reverse" });
    marker.append(svg("path", { d: "M0,0 L10,5 L0,10 z", class: "cost-flow-arrowhead" }));
    defs.append(marker);
    g.append(defs);

    // Claude Code
    g.append(box(10, 70, 140, 70, "cost-flow-box"), text(80, 110, "Claude Code", "cost-flow-title"));

    // Arrow: sent
    g.append(svg("line", { x1: 150, y1: 105, x2: 268, y2: 105, class: "cost-flow-line", "marker-end": "url(#costArrow)" }));
    g.append(text(209, 84, fmt(row.totalInput), "cost-flow-num"), text(209, 125, "tokens sent", "cost-flow-small"));

    // Anthropic API with the cache inside
    g.append(box(270, 10, 320, 200, "cost-flow-api"), text(290, 34, "Anthropic API", "cost-flow-title", "start"));
    g.append(box(290, 46, 280, 84, "cost-flow-cache"), text(306, 68, "Cache", "cost-flow-title", "start"));
    g.append(svg("rect", { x: 306, y: 80, width: 10, height: 10, class: "cost-fill-read" }), text(324, 90, "cache read", "cost-flow-label", "start"), text(554, 90, fmt(row.cacheRead), "cost-flow-value", "end"));
    g.append(svg("rect", { x: 306, y: 104, width: 10, height: 10, class: "cost-fill-write" }), text(324, 114, "cache write", "cost-flow-label", "start"), text(554, 114, fmt(row.cacheWrite), "cost-flow-value", "end"));
    g.append(svg("rect", { x: 306, y: 172, width: 10, height: 10, class: "cost-fill-uncached" }), text(324, 182, "uncached", "cost-flow-label", "start"), text(554, 182, fmt(row.input), "cost-flow-value", "end"));

    // Arrow: the model reads everything
    g.append(svg("line", { x1: 590, y1: 105, x2: 688, y2: 105, class: "cost-flow-line", "marker-end": "url(#costArrow)" }));
    g.append(text(639, 84, fmt(row.totalInput), "cost-flow-num"), text(639, 125, "model reads", "cost-flow-small"), text(639, 141, "all of it", "cost-flow-small"));

    // Model
    g.append(box(690, 70, 160, 70, "cost-flow-box"), text(770, 104, "Model", "cost-flow-title"));
    if (row.model) g.append(text(770, 124, shortModel(row.model), "cost-flow-small"));

    // Output back to Claude Code
    g.append(svg("path", { d: "M770,140 L770,232 L80,232 L80,142", class: "cost-flow-line cost-flow-back", "marker-end": "url(#costArrow)" }));
    g.append(text(425, 226, `${fmt(row.output)} output tokens back`, "cost-flow-label"));
    return g;
}

function shortModel(model) {
    return model.length > 22 ? `${model.slice(0, 21)}\u2026` : model;
}

// One bar for the request: cache read, cache write, uncached, with the cache breakpoint marked.
function breakpointBar(row) {
    const wrap = el("div", "cost-bp");
    const total = row.totalInput;
    const parts = [
        { key: "read", label: "Cache read", tokens: row.cacheRead },
        { key: "write", label: "Cache write", tokens: row.cacheWrite },
        { key: "uncached", label: "Uncached", tokens: row.input },
    ];
    const pct = (n) => (total > 0 ? (n / total) * 100 : 0);

    const bar = el("div", "cost-bp-bar");
    bar.setAttribute("role", "img");
    bar.setAttribute("aria-label", parts.map(p => `${p.label} ${fmt(p.tokens)}`).join(", ") + ". The cache breakpoint is after the cache write.");
    for (const p of parts) {
        if (!p.tokens) continue;
        const seg = el("div", `cost-bp-seg cost-fill-${p.key}`);
        seg.style.flexGrow = String(p.tokens);
        bar.append(seg);
    }
    // The breakpoint sits where the cached part ends and the uncached tail begins.
    const at = pct(row.cacheRead + row.cacheWrite);
    const mark = el("div", "cost-bp-mark");
    mark.style.left = `${at}%`;
    const markLabel = el("span", "cost-bp-mark-label", "cache breakpoint");
    if (at > 70) markLabel.classList.add("cost-bp-mark-label-left");
    mark.append(markLabel);
    const track = el("div", "cost-bp-track");
    track.append(bar, mark);

    const legend = el("ul", "cost-legend");
    for (const p of parts) {
        const item = el("li", "cost-legend-item");
        item.append(el("span", `cost-swatch cost-fill-${p.key}`), el("span", null, `${p.label}: ${fmt(p.tokens)} (${percent(total > 0 ? pct(p.tokens) : null)})`));
        legend.append(item);
    }

    const explain = el("p", "cost-bp-explain");
    explain.append("Everything before the cache breakpoint is cached; only the part after it is sent uncached. ", info(TIPS.breakpoint));
    wrap.append(track, legend, explain);
    return wrap;
}

// ---------- Your prompts ----------

function renderPromptsPanel(s) {
    const list = s.topPrompts;
    if (!list.length) {
        promptsBody.replaceChildren(el("p", "cost-placeholder", "No prompt with usage in this session yet."));
        return;
    }
    const parts = [];
    const used = s.prompts.filter(p => p.tokens > 0).length;
    if (s.promptCount <= 1 && list.length === 1) {
        parts.push(el("p", "cost-prompts-note", "Only one prompt in this session, so this is the whole session."));
    } else if (used > list.length) {
        parts.push(el("p", "cost-prompts-note", `The ${list.length} most expensive of ${used} prompts, in prompt order.`));
    }

    const head = el("div", "cost-prompt cost-prompt-head");
    const payHead = el("span", "cost-prompt-total", "You pay for ");
    payHead.append(info(TIPS.pay));
    head.append(el("span"), el("span", null, "Prompt"), el("span", "cost-prompt-bar-head"), el("span", "cost-prompt-total", "Sent"), payHead);

    // The bar compares what each prompt costs; it is left empty when a price is unknown.
    const max = list.reduce((m, p) => Math.max(m, p.pay ?? 0), 0);
    const ol = el("ol", "cost-prompt-list");
    for (const p of list) {
        const li = el("li", "cost-prompt");
        const num = el("span", "cost-prompt-num", p.number === null ? "-" : `#${p.number}`);

        const main = el("div", "cost-prompt-main");
        const textLine = el("div", "cost-prompt-text", p.text ?? "Earlier prompt (its start is not in the buffer)");
        if (p.fullText) textLine.dataset.tip = p.fullText.length > 500 ? `${p.fullText.slice(0, 500)}\u2026` : p.fullText;
        textLine.tabIndex = 0;
        main.append(textLine, promptMeta(p));

        const barCell = el("div", "cost-prompt-bar");
        const fill = el("div", "cost-prompt-fill");
        fill.style.width = `${p.pay !== null && max > 0 ? Math.max(0.5, (p.pay / max) * 100) : 0}%`;
        barCell.append(fill);

        li.append(num, main, barCell,
            el("span", "cost-prompt-total cost-prompt-sent", fmt(p.sent)),
            el("span", "cost-prompt-total", payText(p.pay)));
        ol.append(li);
    }
    promptsBody.replaceChildren(...parts, head, ol);
}

function promptMeta(p) {
    const meta = el("div", "cost-prompt-meta");
    meta.append(plural(p.requestCount, "request"));
    if (p.largest) meta.append(` · largest request ${fmt(p.largest.tokens)} tokens`);
    return meta;
}

// ---------- Notes ----------

// Requests without usage are not counted. (The measured characters-per-token ratio from tokens.js is
// not shown on the page; later panels may use it for estimates.)
function renderNotes(s) {
    const notes = el("div", "cost-notes");
    if (s.withoutUsage) {
        notes.append(el("p", null, `${plural(s.withoutUsage, "request")} without usage (still running or failed) ${s.withoutUsage === 1 ? "is" : "are"} not counted.`));
    }
    return notes;
}

// ---------- What did the cache save? ----------

// The chart is one SVG in viewBox units; it scales with the panel width.
const CTX = {
    width: 1000,
    left: 74,
    right: 14,
    promptY: 14,     // the "Prompt N" labels
    resetY: 32,      // the reset labels
    plotTop: 44,
    plotBottom: 244,
    sentY: 258,      // the "sent" numbers under the bars
    payY: 272,       // the "you pay for" numbers
    height: 296,
    maxSlot: 96,     // a bar slot never gets wider than this, so a short session does not get fat bars
    charWidth: 6.2,  // rough width of one character of the 11-unit label font, to avoid overlapping labels
};

function renderContextPanel(ctx) {
    const parts = [];
    if (!ctx.bars.length) {
        parts.push(el("p", "cost-placeholder", "No main-thread request with usage in this session yet."));
    } else {
        parts.push(contextChart(ctx), contextLegend());
    }
    if (ctx.subagentRequests > 0) {
        parts.push(el("p", "cost-ctx-note", "Subagent requests are not shown here."));
    }
    contextBody.replaceChildren(...parts);
}

// A round top for the y axis and its step, so there are about four grid lines.
function niceScale(max) {
    if (max <= 0) return { top: 1, step: 1 };
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].find(m => m * mag >= raw) * mag;
    return { top: Math.ceil(max / step) * step, step };
}

function barTip(bar) {
    const prompt = bar.promptNumber !== null ? ` (prompt ${bar.promptNumber})` : "";
    const lines = [
        `Request ${bar.number}${prompt}`,
        `Model: ${bar.model ?? "unknown"}`,
        `Cache read: ${fmt(bar.cacheRead)}`,
        `Cache write: ${fmt(bar.cacheWrite)}`,
        `Uncached: ${fmt(bar.input)}`,
        `Sent: ${fmt(bar.totalInput)}`,
        `You pay for: ${payText(bar.pay)}`,
    ];
    if (bar.reset) lines.push(bar.reset.label);
    return lines.join("\n");
}

function contextChart(ctx) {
    const { bars } = ctx;
    const plotW = CTX.width - CTX.left - CTX.right;
    const plotH = CTX.plotBottom - CTX.plotTop;
    const slot = Math.min(plotW / bars.length, CTX.maxSlot);
    // Two bars per request: what was sent, then what is paid for.
    const barW = Math.max(1, slot * 0.38);
    const barGap = Math.min(2, slot * 0.05);
    const sentX = (i) => xOf(i) + (slot - 2 * barW - barGap) / 2;
    const { top, step } = niceScale(bars.reduce((m, b) => Math.max(m, b.pay ?? 0), ctx.maxTotalInput));
    const yOf = (tokens) => CTX.plotBottom - (tokens / top) * plotH;
    const xOf = (i) => CTX.left + i * slot;

    const g = svg("svg", { viewBox: `0 0 ${CTX.width} ${CTX.height}`, class: "cost-ctx", role: "img" });
    const resets = bars.filter(b => b.reset);
    const resetText = resets.length
        ? `Cache resets: ${resets.map(b => `request ${b.number}, ${b.reset.label.replace("Cache reset: ", "")}`).join("; ")}.`
        : "No cache reset.";
    g.setAttribute("aria-label",
        `${plural(bars.length, "main-thread request")}, the largest sent ${fmt(ctx.maxTotalInput)} tokens. `
        + `Sent and you pay for, per request: ${bars.map(b => `${b.number}: ${fmt(b.totalInput)} and ${payText(b.pay)}`).join("; ")}. ${resetText}`);

    // Grid lines and y axis labels.
    for (let v = 0; v <= top; v += step) {
        const y = yOf(v);
        g.append(svg("line", { x1: CTX.left, y1: y, x2: CTX.width - CTX.right, y2: y, class: v === 0 ? "cost-ctx-axis" : "cost-ctx-grid" }));
        g.append(svg("text", { x: CTX.left - 6, y: y + 4, class: "cost-ctx-tick", "text-anchor": "end" }, fmt(v)));
    }
    g.append(svg("text", { x: 14, y: (CTX.plotTop + CTX.plotBottom) / 2, class: "cost-ctx-caption", "text-anchor": "middle", transform: `rotate(-90 14 ${(CTX.plotTop + CTX.plotBottom) / 2})` }, "tokens"));
    g.append(svg("text", { x: CTX.left + plotW / 2, y: CTX.height - 6, class: "cost-ctx-caption", "text-anchor": "middle" }, "Main-thread requests, in order"));

    // Prompt dividers and labels. A label that would run into the next prompt is shortened to the
    // number; one that would overlap the previous label is left out (the divider stays, and the bar
    // tooltips name the prompt).
    let promptLabelEnd = -Infinity;
    const promptStarts = bars.map((b, i) => (b.promptStart ? i : -1)).filter(i => i >= 0);
    promptStarts.forEach((i, k) => {
        const bar = bars[i];
        const x = xOf(i);
        if (i > 0) g.append(svg("line", { x1: x, y1: CTX.promptY + 4, x2: x, y2: CTX.plotBottom, class: "cost-ctx-prompt-line" }));
        const room = (k + 1 < promptStarts.length ? xOf(promptStarts[k + 1]) : CTX.width) - 4;
        const label = x + 3 < promptLabelEnd + 6 ? undefined : [`Prompt ${bar.promptNumber}`, String(bar.promptNumber)]
            .find((t, j) => x + 3 + t.length * CTX.charWidth <= room || j === 1);
        if (label) {
            g.append(svg("text", { x: x + 3, y: CTX.promptY, class: "cost-ctx-prompt-label" }, label));
            promptLabelEnd = x + 3 + label.length * CTX.charWidth;
        }
    });

    // The bars, bottom to top: cache read, cache write, uncached (the order of the breakpoint bar in "One request up close").
    bars.forEach((bar, i) => {
        const x = sentX(i);
        let base = CTX.plotBottom;
        for (const [key, tokens] of [["read", bar.cacheRead], ["write", bar.cacheWrite], ["uncached", bar.input]]) {
            if (!tokens) continue;
            const h = (tokens / top) * plotH;
            g.append(svg("rect", { x, y: base - h, width: barW, height: h, class: `cost-fill-${key}` }));
            base -= h;
        }
        if (bar.pay) {
            const h = (bar.pay / top) * plotH;
            g.append(svg("rect", { x: x + barW + barGap, y: CTX.plotBottom - h, width: barW, height: h, class: "cost-fill-pay" }));
        }
    });
    appendBarNumbers(g, bars, slot, xOf);

    // Reset markers: a dashed line down to the bar, a marker, and a text label on its own row (the
    // prompt labels have the row above). The label goes between the previous label (or marker) and the
    // next marker: the full cause when it fits, else "reset", else no text. The marker always stays,
    // and the bar tooltip and the chart's aria-label always give the full cause.
    const resetBars = bars.map((bar, i) => ({ bar, x: xOf(i) + slot / 2 })).filter(r => r.bar.reset);
    const placed = placeResetLabels(resetBars.map(r => ({ x: r.x, label: r.bar.reset.label })), { width: CTX.width, charWidth: CTX.charWidth, left: CTX.left });
    resetBars.forEach(({ bar, x: cx }, k) => {
        g.append(svg("line", { x1: cx, y1: CTX.resetY + 4, x2: cx, y2: yOf(Math.max(bar.totalInput, bar.pay ?? 0)) - 2, class: "cost-ctx-reset-line" }));
        g.append(svg("path", { d: `M${cx - 5},${CTX.resetY + 3} L${cx + 5},${CTX.resetY + 3} L${cx},${CTX.resetY + 10} z`, class: "cost-ctx-reset-mark" }));
        const p = placed[k];
        if (p) g.append(svg("text", { x: p.anchorX, y: CTX.resetY, class: "cost-ctx-reset-label", "text-anchor": p.anchor }, p.text));
    });

    // Hover areas, one per bar slot and on top of everything, so thin bars are easy to point at.
    bars.forEach((bar, i) => {
        const hit = svg("rect", { x: xOf(i), y: CTX.plotTop - 14, width: slot, height: plotH + 14, class: "cost-ctx-hit" });
        hit.dataset.tip = barTip(bar);
        g.append(hit);
    });
    return g;
}

// The two numbers of each request under its bars: in full when they fit the slot, else in thousands,
// else not at all (the bar tooltips and the chart's aria-label always have them).
function appendBarNumbers(g, bars, slot, xOf) {
    const short = (n) => (n < 1000 ? String(Math.round(n)) : `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`);
    const texts = (format) => bars.map(b => [format(b.totalInput), b.pay === null ? "-" : format(b.pay)]);
    const fits = (list) => list.every(pair => pair.every(t => t.length * CTX.charWidth + 4 <= slot));
    const list = [texts(n => fmt(Math.round(n))), texts(short)].find(fits);
    if (!list) return;
    g.append(svg("text", { x: CTX.left - 6, y: CTX.sentY, class: "cost-ctx-tick", "text-anchor": "end" }, "Sent"));
    g.append(svg("text", { x: CTX.left - 6, y: CTX.payY, class: "cost-ctx-pay-num", "text-anchor": "end" }, "You pay for"));
    list.forEach(([sent, pay], i) => {
        const x = xOf(i) + slot / 2;
        g.append(svg("text", { x, y: CTX.sentY, class: "cost-ctx-sent-num", "text-anchor": "middle" }, sent));
        g.append(svg("text", { x, y: CTX.payY, class: "cost-ctx-pay-num", "text-anchor": "middle" }, pay));
    });
}

function contextLegend() {
    const legend = el("ul", "cost-legend");
    const item = (swatchClass, text) => {
        const li = el("li", "cost-legend-item");
        li.append(el("span", swatchClass), el("span", null, text));
        return li;
    };
    const sentTitle = el("li", "cost-legend-item", "Sent:");
    const payTip = el("li", "cost-legend-item");
    payTip.append(info(TIPS.pay));
    legend.append(
        sentTitle,
        item("cost-swatch cost-fill-read", "Cache read"),
        item("cost-swatch cost-fill-write", "Cache write"),
        item("cost-swatch cost-fill-uncached", "Uncached"),
        item("cost-swatch cost-fill-pay", "You pay for"),
        payTip,
        item("cost-ctx-swatch-prompt", "Prompt starts"),
        item("cost-ctx-swatch-reset", "Cache reset"),
    );
    return legend;
}
