// Models page: the capability table from the stored GET /v1/models response ("ModelSpecs").
// The page depends only on what the server sends it: the model list and whether a credential is held
// ("CredentialState"), never on the request buffer. The table model and the texts are in
// models-model.js; this file keeps the page live over SignalR and renders. All values are inserted as text.

import {
    buildModelsTable, capabilityTooltip, detailLinesOf, EFFORT_LABEL_TOOLTIP, emptyStateOf, isExpanded, loadErrorText,
    NOT_SUPPORTED_LABEL_TOOLTIP, SUPPORTED_LABEL_TOOLTIP, THINKING_LABEL_TOOLTIP, thinkingModeTooltip, toggleExpanded,
} from "./models-model.js";

const connection = new signalR.HubConnectionBuilder()
    .withUrl("/hub")
    .withAutomaticReconnect()
    .build();

let modelSpecs = null;          // latest /v1/models response from the server, or null
// The server holds a credential from a forwarded request (a flag only). null until the first
// CredentialState has arrived, so the page does not guess an empty state before the server has spoken.
// A reconnect keeps the last known value until the server sends it again, so it does not flash either.
let credentialHeld = null;
let loading = false;            // a "Load model overview" load is running
let loadError = null;           // the message for the last failed load, or null
let expandedIds = new Set();    // model ids whose detail row is open (collapsed by default)

const COLUMN_COUNT = 5;

const summary = document.getElementById("summary");
const emptyState = document.getElementById("emptyState");
const emptyText = document.getElementById("emptyText");
const emptyWays = document.getElementById("emptyWays");
const loadRow = document.getElementById("loadRow");
const loadBtn = document.getElementById("loadBtn");
const loadStatus = document.getElementById("loadStatus");
const credentialStatus = document.getElementById("credentialStatus");
const loadErrorEl =document.getElementById("loadError");
const content = document.getElementById("content");
const modelRows = document.getElementById("modelRows");

connection.on("ModelSpecs", (specs) => {
    modelSpecs = specs ?? null;
    render();
});

connection.on("CredentialState", (state) => {
    credentialHeld = Boolean(state && state.held === true);
    render();
});

// No Clear button: the Models page is a load-once page; Clear on the other pages empties the
// request buffer and keeps the model list (Tore, 2026-12-18).

// One click, one GET /v1/models?limit=1000 on the server. The hub method takes no arguments.
loadBtn.addEventListener("click", async () => {
    if (loading || !credentialHeld) return;
    loading = true;
    loadError = null;
    render();
    try {
        const result = await connection.invoke("LoadModelOverview");
        loadError = loadErrorText(result);
    } catch (err) {
        console.error("Load model overview failed:", err);
        loadError = loadErrorText(null);
    }
    loading = false;
    render();
});

// Until the hub has sent CredentialState this shows only "Connecting..."; ModelSpecs and
// CredentialState follow as soon as the hub is connected.
render();

try {
    await connection.start();
} catch (err) {
    console.error("SignalR connection error:", err);
}

// ---------- Rendering ----------

function render() {
    const table = buildModelsTable(modelSpecs);

    if (table.count === 0) {
        const state = emptyStateOf({ credentialHeld, loading });
        summary.textContent = "0 models";
        emptyText.textContent = state.text;
        emptyText.classList.toggle("models-connecting", state.connecting);
        emptyWays.replaceChildren(...state.ways.map(way => {
            const li = document.createElement("li");
            const label = document.createElement("strong");
            label.textContent = way.label;
            li.append(label, document.createTextNode(` ${way.text}`));
            return li;
        }));
        emptyWays.hidden = state.ways.length === 0;
        loadRow.hidden = state.connecting;
        loadBtn.disabled = !state.buttonEnabled;
        loadStatus.textContent = loading ? "Loading..." : "";
        credentialStatus.textContent = state.status;
        credentialStatus.hidden = state.connecting;
        loadErrorEl.textContent = loadError ?? "";
        loadErrorEl.hidden = !loadError || state.connecting;
        emptyState.hidden = false;
        content.hidden = true;
        return;
    }

    const n = table.count;
    summary.textContent = `${n} ${n === 1 ? "model" : "models"}`;
    emptyState.hidden = true;
    content.hidden = false;
    const rows = [];
    for (const group of table.groups) {
        rows.push(groupRow(group));
        for (const row of group.rows) rows.push(...modelRowPair(row));
    }
    modelRows.replaceChildren(...rows);
}

function groupRow(group) {
    const tr = document.createElement("tr");
    tr.className = "group-row";
    const th = document.createElement("th");
    th.colSpan = COLUMN_COUNT;
    th.scope = "colgroup";
    th.textContent = `${group.label} (${group.rows.length})`;
    if (group.line) th.title = `line: ${group.line}`;
    tr.append(th);
    return tr;
}

// A model row and its detail row. The disclosure button in the model cell carries
// aria-expanded (Enter and Space work as on any button); a click anywhere on the row toggles too.
function modelRowPair(row) {
    const open = isExpanded(expandedIds, row.id);
    const detailId = `detail-${row.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;

    const tr = document.createElement("tr");
    tr.className = "model-row";
    if (open) tr.classList.add("expanded");
    if (row.lifecycle.stage && row.lifecycle.stage !== "active") tr.classList.add("not-active");

    const detail = document.createElement("tr");
    detail.className = "detail-row";
    detail.id = detailId;
    detail.hidden = !open;
    const detailCell = document.createElement("td");
    detailCell.colSpan = COLUMN_COUNT;
    detailCell.append(detailContent(row.detail));
    detail.append(detailCell);

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "model-toggle";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-controls", detailId);
    toggle.title = "Show or hide the model id, effort levels, thinking modes and features";

    tr.addEventListener("click", () => {
        expandedIds = toggleExpanded(expandedIds, row.id);
        const value = isExpanded(expandedIds, row.id);
        tr.classList.toggle("expanded", value);
        toggle.setAttribute("aria-expanded", String(value));
        detail.hidden = !value;
    });

    tr.append(
        modelCell(row, toggle),
        dateCell(row.released),
        numberCell(row.maxInputTokens, "max_input_tokens"),
        numberCell(row.maxTokens, "max_tokens"),
        lifecycleCell(row.lifecycle),
    );
    return [tr, detail];
}

function modelCell(row, toggle) {
    const td = document.createElement("td");
    td.className = "model-cell";

    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.setAttribute("aria-hidden", "true");
    arrow.innerHTML = "&#9654;";

    const name = document.createElement("span");
    name.className = "model-name";
    name.textContent = row.displayName;

    toggle.append(arrow, name);

    // The model id is not repeated here; it is the first line of the expanded detail.
    td.append(toggle);
    return td;
}

function dateCell(value) {
    const td = document.createElement("td");
    td.className = "date";
    if (value === null) {
        td.textContent = "unknown";
        td.classList.add("muted");
        td.title = "created_at not in the response";
    } else {
        td.textContent = value;
    }
    return td;
}

function numberCell(value, field) {
    const td = document.createElement("td");
    td.className = "num";
    if (value === null) {
        td.textContent = "unknown";
        td.classList.add("muted");
        td.title = `${field} not in the response`;
    } else {
        td.textContent = value.toLocaleString("en-US");
    }
    return td;
}

function lifecycleCell(lc) {
    const td = document.createElement("td");
    td.className = "lifecycle-cell";
    if (!lc.stage) {
        td.textContent = "unknown";
        td.classList.add("muted");
        return td;
    }
    const stage = document.createElement("span");
    stage.className = `lifecycle lifecycle-${lc.stage === "active" ? "active" : "other"}`;
    stage.textContent = lc.stage;
    td.append(stage);
    if (lc.retiresAt) {
        const when = document.createElement("div");
        when.className = "lifecycle-date";
        when.textContent = `retires ${lc.retiresAt}`;
        td.append(when);
    }
    if (lc.deprecatedAt && lc.stage !== "active") td.title = `deprecated_at ${lc.deprecatedAt}`;
    return td;
}

// ---------- Expanded detail ----------

function detailContent(detail) {
    const wrap = document.createElement("div");
    wrap.className = "model-detail";

    const groups = document.createElement("dl");
    groups.className = "detail-groups";
    const modelId = document.createElement("code");
    modelId.className = "model-id";
    modelId.textContent = detail.modelId ?? "unknown";
    const lines = {
        modelId: () => detailGroup("Model ID", "id", [modelId]),
        effort: () => detailGroup("Effort levels", EFFORT_LABEL_TOOLTIP, stateList(detail.effort), true),
        thinking: () => detailGroup("Thinking modes", THINKING_LABEL_TOOLTIP, stateList(detail.thinking, thinkingModeTooltip), true),
        supported: () => detailGroup("Supported features", SUPPORTED_LABEL_TOOLTIP,
            detail.supported.length
                ? detail.supported.map(o => chip(label(o.name), capabilityTooltip(o.name, o.parts)))
                : [muted("none reported")]),
        notSupported: () => detailGroup("Not supported", NOT_SUPPORTED_LABEL_TOOLTIP,
            detail.notSupported.map(name => chip(label(name), capabilityTooltip(name)))),
    };
    // detailLinesOf leaves out "Not supported" when the model has no unsupported features.
    groups.append(...detailLinesOf(detail).flatMap(key => lines[key]()));

    wrap.append(groups);
    return wrap;
}

// spoken: also put the hint in visually hidden text, for screen readers (the title alone is mouse only).
function detailGroup(title, hint, children, spoken = false) {
    const dt = document.createElement("dt");
    dt.textContent = title;
    dt.title = hint;
    if (spoken) dt.append(hiddenText(hint));
    const dd = document.createElement("dd");
    dd.append(...children);
    return [dt, dd];
}

// Effort levels or thinking modes: chips, or "supported" / "not supported" / "unknown".
// tooltipOf gives the tooltip for an item, or null (effort levels get none).
function stateList({ state, items }, tooltipOf = () => null) {
    if (items.length === 0) {
        return [state === "supported" ? document.createTextNode("supported") : muted(state)];
    }
    const chips = items.map(item => chip(item, tooltipOf(item)));
    // For example thinking { supported: false } that still lists "disabled" as a type.
    if (state === "not supported") return [muted("not supported; types reported: "), ...chips];
    return chips;
}

function muted(text) {
    const span = document.createElement("span");
    span.className = "muted";
    span.textContent = text;
    return span;
}

// A chip with an optional tooltip. The tooltip is the native title (mouse) and is also in
// visually hidden text inside the chip, so a screen reader reads it after the name.
function chip(text, title) {
    const span = document.createElement("span");
    span.className = "chip";
    span.textContent = text;
    if (title) {
        span.title = title;
        span.append(hiddenText(title));
    }
    return span;
}

function hiddenText(text) {
    const span = document.createElement("span");
    span.className = "visually-hidden";
    span.textContent = `: ${text.replace(/\n/g, " ")}`;
    return span;
}

// API keys as words: "server_tools" becomes "server tools".
function label(key) {
    return key.replace(/_/g, " ");
}
