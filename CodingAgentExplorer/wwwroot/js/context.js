// Context page: how big each main-thread request of one session is, and roughly what it is made of.
// This file keeps the page live over SignalR, handles the session dropdown and draws the chart. The
// numbers come from context-model.js (pure, tested with Node). The page is only about size: caching,
// prices and output belong to the Cost page.

import { listSessions } from "./cost-model.js";
import { PARTS, aboutText, contextSizeOf, layoutBars } from "./context-model.js";

const connection = new signalR.HubConnectionBuilder()
    .withUrl("/hub")
    .withAutomaticReconnect()
    .build();

let requests = [];
let selectedSession = null;  // null: follow the latest session
let renderPending = false;

const summary = document.getElementById("summary");
const emptyState = document.getElementById("emptyState");
const panel = document.getElementById("panel");
const legend = document.getElementById("legend");
const chart = document.getElementById("chart");
const note = document.getElementById("note");
const sessionFilter = document.getElementById("sessionFilter");
const sessionSelect = document.getElementById("sessionSelect");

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
    const last = listSessions(requests).at(-1);
    // Picking the latest session means "follow the latest" again.
    selectedSession = last && sessionSelect.value === last.id ? null : sessionSelect.value;
    render();
});

window.addEventListener("resize", scheduleRender);

// Several messages can arrive at once (History, then a burst of NewRequest); render once per frame.
function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
        renderPending = false;
        render();
    });
}

// ---------- Small helpers ----------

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

function fmt(n) {
    return n.toLocaleString("en-US");
}

function plural(n, word) {
    return `${fmt(n)} ${n === 1 ? word : word + "s"}`;
}

function formatTime(ts) {
    const t = ts ? Date.parse(ts) : Number.NaN;
    if (Number.isNaN(t)) return "-";
    return new Date(t).toLocaleTimeString("en-US", { hour12: false });
}

// ---------- The page ----------

legend.append(...PARTS.map(part => {
    const li = el("li");
    li.title = part.hint;
    li.append(el("span", `ctx-swatch ctx-fill-${part.key}`), el("span", null, part.label));
    return li;
}));

function render() {
    const sessions = listSessions(requests);
    if (selectedSession && !sessions.some(s => s.id === selectedSession)) selectedSession = null;
    const current = selectedSession
        ? sessions.find(s => s.id === selectedSession)
        : sessions.at(-1);
    renderSessionFilter(sessions, current);

    const data = contextSizeOf(current);
    summary.textContent = plural(data.bars.length, "request");
    emptyState.hidden = Boolean(current);
    panel.hidden = !current;
    if (!current) {
        hideTip();
        chart.replaceChildren();
        return;
    }
    renderChart(data, current.id);
    renderNote(data);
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
        const latest = i === wanted.length - 1 ? ", latest" : "";
        const label = `${formatTime(s.firstTimestamp)}, ${s.id.slice(0, 8)} (${plural(s.requests.length, "request")}${latest})`;
        if (opt.textContent !== label) opt.textContent = label;
        if (sessionSelect.options[i] !== opt) sessionSelect.insertBefore(opt, sessionSelect.options[i] ?? null);
    });
    if (show && current && sessionSelect.value !== current.id) sessionSelect.value = current.id;
}

function renderNote(data) {
    const lines = [];
    if (data.bars.length) {
        lines.push("The API reports only the total tokens received. The split is an estimate, from each part's share of the text in the request.");
    }
    if (data.subagentRequests > 0) lines.push("Subagent requests are not shown here.");
    note.textContent = lines.join(" ");
}

// ---------- The chart ----------

// Sizes in pixels. The chart is drawn at its real size, so the text never shrinks with the window.
const SIZE = {
    axis: 74,
    promptRow: 30,       // the "Prompt N" labels, at the top
    totalRow: 28,        // room for a total above the tallest bar
    totalRowRotated: 74, // the same when the totals are written vertically
    bottom: 12,
    minHeight: 340,
    labelWidth: 78,      // a slot must be this wide for a total such as "159,560" written horizontally
    minSlot: 26,
    maxSlot: 130,
    charWidth: 8.5,      // rough width of one character of a prompt label
};

let shownSession = null;

function renderChart(data, sessionId) {
    const { bars } = data;
    const oldScroll = chart.querySelector(".ctx-scroll");
    const sameSession = sessionId === shownSession;
    // Follow the newest bar, unless the user has scrolled back to look at an earlier one.
    const follow = !sameSession || !oldScroll || oldScroll.scrollLeft + oldScroll.clientWidth >= oldScroll.scrollWidth - 4;
    const scrollLeft = oldScroll?.scrollLeft ?? 0;
    const focusedId = chart.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    shownSession = sessionId;
    if (!sameSession) pinnedId = null;
    if (!bars.length) {
        hideTip();
        chart.replaceChildren(el("p", "cost-placeholder", "No main-thread request with usage in this session yet."));
        return;
    }

    const available = Math.max(200, chart.clientWidth - SIZE.axis);
    const layout = layoutBars(bars.length, available, SIZE);
    // Fill the window down to its lower edge, with room for a scrollbar and the note below the chart.
    const height = Math.max(SIZE.minHeight, Math.floor(window.innerHeight - chart.getBoundingClientRect().top - document.querySelector("main").scrollTop - 110));
    const plot = {
        top: SIZE.promptRow + (layout.rotate ? SIZE.totalRowRotated : SIZE.totalRow),
        bottom: height - SIZE.bottom,
    };
    const { top, step } = niceScale(data.maxTotal);
    const yOf = (tokens) => plot.bottom - (tokens / top) * (plot.bottom - plot.top);
    const ticks = [];
    for (let v = 0; v <= top; v += step) ticks.push(v);

    const axis = svg("svg", { width: SIZE.axis, height, class: "ctx-axis", "aria-hidden": "true" });
    for (const v of ticks) axis.append(svg("text", { x: SIZE.axis - 8, y: yOf(v) + 4, class: "ctx-tick", "text-anchor": "end" }, fmt(v)));
    axis.append(svg("text", { x: SIZE.axis - 8, y: 16, class: "ctx-tick", "text-anchor": "end" }, "tokens"));

    const g = svg("svg", { width: layout.width, height, role: "group" });
    g.setAttribute("aria-label", `${plural(bars.length, "main-thread request")}, the largest sent ${fmt(data.maxTotal)} tokens.`);
    drawPrompts(g, bars, layout, height);
    for (const v of ticks) {
        g.append(svg("line", { x1: 0, y1: yOf(v), x2: layout.width, y2: yOf(v), class: v === 0 ? "cost-ctx-axis" : "cost-ctx-grid" }));
    }
    bars.forEach((bar, i) => drawBar(g, bar, i * layout.slot, layout, yOf));
    bars.forEach((bar, i) => g.append(hitArea(bar, i * layout.slot, layout.slot, height)));

    const scroll = el("div", "ctx-scroll");
    scroll.append(g);
    chart.replaceChildren(axis, scroll);
    scroll.scrollLeft = follow ? scroll.scrollWidth : scrollLeft;
    scroll.addEventListener("scroll", hideTip, { passive: true });

    restoreTip(bars, focusedId);
}

// A round top for the y axis and its step, so there are about four grid lines.
function niceScale(max) {
    if (max <= 0) return { top: 1, step: 1 };
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = Math.max(1, [1, 2, 2.5, 5, 10].find(m => m * mag >= raw) * mag);
    return { top: Math.ceil(max / step) * step, step };
}

// The bars of one prompt share a background and a label. A label that does not fit is shortened to the
// number, and left out when that does not fit either (the details of each bar name the prompt).
function drawPrompts(g, bars, layout, height) {
    const starts = bars.map((b, i) => (b.promptStart ? i : -1)).filter(i => i >= 0);
    starts.forEach((i, k) => {
        const x = i * layout.slot;
        const width = ((starts[k + 1] ?? bars.length) - i) * layout.slot;
        if (k % 2 === 0) g.append(svg("rect", { x, y: 0, width, height, class: "ctx-prompt-band" }));
        const number = String(bars[i].promptNumber);
        const label = [`Prompt ${number}`, number].find(t => t.length * SIZE.charWidth + 8 <= width);
        if (label) g.append(svg("text", { x: x + width / 2, y: 20, class: "ctx-prompt-label", "text-anchor": "middle" }, label));
    });
}

function drawBar(g, bar, x, layout, yOf) {
    const width = layout.slot * 0.72;
    const left = x + (layout.slot - width) / 2;
    const parts = bar.parts ?? [{ key: "unknown", tokens: bar.total }];
    let base = 0;
    for (const part of parts) {
        if (!part.tokens) continue;
        const y = yOf(base + part.tokens);
        const h = yOf(base) - y;
        g.append(svg("rect", { x: left, y, width, height: h, class: `ctx-fill-${part.key}` }));
        // A thin line between two parts, unless the part is too thin to spare the room.
        if (base > 0 && h > 5) g.append(svg("line", { x1: left, y1: yOf(base), x2: left + width, y2: yOf(base), class: "ctx-divider" }));
        base += part.tokens;
    }
    const cx = x + layout.slot / 2;
    const y = yOf(bar.total) - 8;
    g.append(layout.rotate
        ? svg("text", { x: cx + 6, y, class: "ctx-total", transform: `rotate(-90 ${cx + 6} ${y})` }, fmt(bar.total))
        : svg("text", { x: cx, y, class: "ctx-total", "text-anchor": "middle" }, fmt(bar.total)));
}

// One area per bar, on top of everything and as high as the chart, so a bar is easy to point at.
function hitArea(bar, x, width, height) {
    const hit = svg("rect", { x: x + 1, y: 1, width: width - 2, height: height - 2, rx: 4, class: "ctx-hit", tabindex: 0, role: "button" });
    hit.dataset.id = bar.id;
    hit.setAttribute("aria-label", tipText(bar));
    hit.addEventListener("mouseenter", () => showTip(bar, hit));
    hit.addEventListener("mouseleave", showPinnedOrHide);
    hit.addEventListener("focus", () => { if (hit.matches(":focus-visible")) showTip(bar, hit); });
    hit.addEventListener("blur", showPinnedOrHide);
    hit.addEventListener("click", () => togglePin(bar, hit));
    hit.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        togglePin(bar, hit);
    });
    return hit;
}

// ---------- The numbers of one bar ----------

// Hovering shows them; a click keeps them on the page until the next click on the bar, a click
// elsewhere or Escape.
const tip = el("div", "ctx-tip");
tip.hidden = true;
document.body.append(tip);
let pinnedId = null;
let shownBars = new Map(); // bar id -> bar, of the chart on the page
let hoveredId = null;

function percentText(p) {
    if (p > 0 && p < 1) return "<1%";
    return `${Math.round(p)}%`;
}

function titleOf(bar) {
    return `Request ${bar.number}${bar.promptNumber === null ? "" : `, prompt ${bar.promptNumber}`}`;
}

function tipText(bar) {
    const parts = bar.parts?.map(p => `${p.label} ${aboutText(p.tokens)}`).join(", ") ?? "the split is not available";
    return `${titleOf(bar)}: ${fmt(bar.total)} tokens sent. ${parts}.`;
}

function hitOf(id) {
    return [...chart.querySelectorAll(".ctx-hit")].find(h => h.dataset.id === id);
}

function showTip(bar, target) {
    hoveredId = bar.id;
    const table = el("table");
    // Top to bottom as in the bar, so the last part comes first.
    for (const p of [...(bar.parts ?? [])].reverse()) {
        const row = el("tr");
        const name = el("td");
        name.append(el("span", `ctx-swatch ctx-fill-${p.key}`), p.label);
        row.append(name, el("td", null, aboutText(p.tokens)), el("td", null, percentText(p.percent)));
        table.append(row);
    }
    const total = el("tr", "ctx-tip-total");
    total.append(el("td", null, "Total tokens sent"), el("td", null, fmt(bar.total)), el("td"));
    table.append(total);
    tip.replaceChildren(el("div", "ctx-tip-title", titleOf(bar)), el("div", "ctx-tip-sub", bar.model ?? "unknown model"), table);
    if (!bar.parts) tip.append(el("div", "ctx-tip-sub", "The split is not available for this request."));
    tip.hidden = false;

    // Beside the bar, so the bar itself stays visible: to the right, or to the left when there is no room.
    const r = target.getBoundingClientRect();
    const right = r.right + 8;
    const left = right + tip.offsetWidth > window.innerWidth - 8 ? r.left - tip.offsetWidth - 8 : right;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, Math.min(r.top + 40, window.innerHeight - tip.offsetHeight - 8))}px`;
}

function hideTip() {
    hoveredId = null;
    tip.hidden = true;
}

function showPinnedOrHide() {
    const bar = shownBars.get(pinnedId);
    const hit = bar && hitOf(pinnedId);
    if (hit) showTip(bar, hit);
    else hideTip();
}

function togglePin(bar, hit) {
    pinnedId = pinnedId === bar.id ? null : bar.id;
    markPinned();
    if (pinnedId) showTip(bar, hit);
    else hideTip();
}

function markPinned() {
    for (const h of chart.querySelectorAll(".ctx-hit")) {
        h.classList.toggle("ctx-hit-pinned", h.dataset.id === pinnedId);
        h.setAttribute("aria-pressed", String(h.dataset.id === pinnedId));
    }
}

// The chart is redrawn for each new request: put back the keyboard focus, the pin and the open numbers.
function restoreTip(bars, focusedId) {
    shownBars = new Map(bars.map(b => [b.id, b]));
    if (!shownBars.has(pinnedId)) pinnedId = null;
    markPinned();
    const wasShown = tip.hidden ? null : hoveredId;
    if (focusedId) hitOf(focusedId)?.focus({ preventScroll: true });
    const id = shownBars.has(wasShown) ? wasShown : pinnedId;
    if (id) showTip(shownBars.get(id), hitOf(id));
    else hideTip();
}

function unpin() {
    pinnedId = null;
    markPinned();
    hideTip();
}

document.addEventListener("click", (e) => { if (pinnedId && !e.target.closest?.(".ctx-hit")) unpin(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") unpin(); });
document.querySelector("main").addEventListener("scroll", hideTip, { passive: true });

// ---------- Start ----------

try {
    await connection.start();
} catch (err) {
    console.error("SignalR connection error:", err);
}
