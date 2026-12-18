// Pure ES module (no DOM) for the Models page: turns the stored GET /v1/models response
// ("ModelSpecs" over SignalR) into table rows grouped by model line, and picks the empty-state text and button state.
// Everything shown comes from the response itself; nothing about any model is hard-coded here,
// except the display order of the model lines (LINE_ORDER). The tooltip texts explain what a feature
// or thinking mode is, keyed by the API's names, and say nothing about any model.
// Field names are the API's. The page does not look at the request buffer.

import { modelListOf } from "./model-specs.js";

// The button's label, also used in the texts below.
export const LOAD_BUTTON_LABEL = "Load model overview";

const DESKTOP_ROUTE = "restart Claude Desktop through the proxy";

// Display order for effort levels. Only used to sort what the response lists; a level that is not
// named here is still shown, after these, in the order the response gives.
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

// Capability groups shown on their own in the detail; every other key goes to supported / not supported.
const OWN_GROUPS = new Set(["effort", "thinking"]);

// ---------- Tooltips ----------
// What each capability is, keyed by the API's key in capabilities (never by display text).
// These say what a feature is, never anything about a particular model. A key without an entry
// gets no tooltip, so a capability Anthropic adds later shows up as a plain chip.
// Source: the Models API reference (capabilities object) and the feature pages it links to.
export const CAPABILITY_TOOLTIPS = Object.freeze({
    async_tools: "Your app can answer a slow tool call with a running result and send the outcome later, so Claude keeps working while the tool runs.",
    batch: "Send many Messages requests as one batch through the Message Batches API, processed asynchronously at a lower price.",
    citations: "Claude can point to the exact passages in your documents that support each part of its answer.",
    code_execution: "Programmatic tool calling: code that Claude runs in the code execution tool can call the request's other tools.",
    context_management: "Server-side strategies that keep a long conversation within the context window by clearing old tool results or thinking, or by compacting it.",
    image_input: "The model accepts images as input (image content blocks).",
    pdf_input: "The model accepts PDF documents as input (PDF content blocks).",
    server_tools: "Tools that Anthropic runs on its servers, so your code does not execute them.",
    structured_outputs: "Responses that follow a JSON schema you supply, and strict schema validation of tool names and inputs.",
});

// What each thinking mode (a thinking.type value in a request) means, keyed by the API's key.
export const THINKING_MODE_TOOLTIPS = Object.freeze({
    adaptive: "Claude decides whether and how much to think before it answers.",
    enabled: "Extended thinking with a token budget you set in budget_tokens.",
    disabled: "Thinking turned off: Claude answers without thinking first.",
    between_tools: "No thinking before the answer; short progress notes Claude writes between tool calls come back as thinking blocks.",
});

// Tooltips on the group labels of the expanded detail. Effort levels get one label tooltip,
// not one per level, because what a level does depends on the model.
export const EFFORT_LABEL_TOOLTIP = "How many tokens Claude spends on a response, including thinking and tool calls (output_config.effort). Levels are relative to each model, so the same level can behave differently on another model.";
export const THINKING_LABEL_TOOLTIP = "The thinking.type values this model accepts in a request. Hover a mode for what it does.";
export const SUPPORTED_LABEL_TOOLTIP = "Features this model supports. Hover a name for what it is.";
export const NOT_SUPPORTED_LABEL_TOOLTIP = "Features this model does not support. Hover a name for what it is.";

// A sub-entry key without its trailing date or version tag: "clear_tool_uses_20250919" becomes
// "clear_tool_uses". Strips one trailing token that is an 8-digit date or a version such as "v2".
export function stripVersionTag(key) {
    if (typeof key !== "string") return "";
    const stripped = key.replace(/_(?:\d{8}|v\d+)$/i, "");
    return stripped || key;
}

// The tooltip for a capability chip, or null when the key has no explanation.
// parts are the sub-entry keys as the API names them; they are added as "Includes: ..." in words,
// with the date or version tags removed and duplicates dropped.
export function capabilityTooltip(key, parts = []) {
    if (!Object.hasOwn(CAPABILITY_TOOLTIPS, key)) return null;
    const text = CAPABILITY_TOOLTIPS[key];
    const names = [...new Set((parts ?? []).map(p => stripVersionTag(p).replaceAll("_", " ")).filter(Boolean))];
    return names.length ? `${text}\nIncludes: ${names.join(", ")}` : text;
}

// The tooltip for a thinking mode chip, or null when the mode has no explanation.
export function thinkingModeTooltip(key) {
    return Object.hasOwn(THINKING_MODE_TOOLTIPS, key) ? THINKING_MODE_TOOLTIPS[key] : null;
}

// The supported entries of a capability group such as capabilities.effort or
// capabilities.thinking.types: the keys whose value is { supported: true }, in response order.
export function supportedKeys(group) {
    if (!group || typeof group !== "object") return [];
    return Object.entries(group)
        .filter(([key, value]) => key !== "supported" && isSupported(value))
        .map(([key]) => key);
}

// Effort levels: { state: "supported" | "not supported" | "unknown", levels: [...] }.
export function effortOf(capabilities) {
    const effort = capabilities && typeof capabilities === "object" ? capabilities.effort : null;
    if (!effort || typeof effort !== "object") return { state: "unknown", levels: [] };
    if (effort.supported === false) return { state: "not supported", levels: [] };
    const levels = supportedKeys(effort).sort((a, b) => rank(a) - rank(b));
    return { state: "supported", levels };
}

// Thinking types: { state: "supported" | "not supported" | "unknown", types: [...] }.
// Types are listed as the response gives them, so "disabled" shows when the model reports it.
export function thinkingOf(capabilities) {
    const thinking = capabilities && typeof capabilities === "object" ? capabilities.thinking : null;
    if (!thinking || typeof thinking !== "object") return { state: "unknown", types: [] };
    const types = supportedKeys(thinking.types);
    if (thinking.supported === false) return { state: "not supported", types };
    return { state: "supported", types };
}

// The other capabilities: [{ name, supported, parts }].
// parts are the supported sub-entries of a group (for example server_tools.web_search).
export function otherCapabilitiesOf(capabilities) {
    if (!capabilities || typeof capabilities !== "object") return [];
    const out = [];
    for (const [name, value] of Object.entries(capabilities)) {
        if (OWN_GROUPS.has(name) || !value || typeof value !== "object") continue;
        if (typeof value.supported !== "boolean") continue;
        out.push({ name, supported: value.supported, parts: supportedKeys(value) });
    }
    return out;
}

// Lifecycle: { stage, deprecatedAt, retiresAt }, dates as YYYY-MM-DD or null.
export function lifecycleOf(model) {
    const stage = typeof model?.lifecycle === "string" && model.lifecycle ? model.lifecycle : null;
    return {
        stage,
        deprecatedAt: dateOnly(model?.deprecated_at),
        retiresAt: dateOnly(model?.retires_at),
    };
}

// Display order for model lines (the API's "line" field). This order is the only thing built in:
// a line not named here is still shown, after these, ordered by its newest release.
export const LINE_ORDER = ["fable", "opus", "sonnet", "haiku"];

// One row per model, in the response order. Each row: id, displayName, line, released,
// maxInputTokens, maxTokens, lifecycle, and detail (shown when the row is expanded).
export function modelRowsOf(specs) {
    return modelListOf(specs).map(m => ({
        id: m.id,
        displayName: typeof m.display_name === "string" && m.display_name ? m.display_name : m.id,
        line: typeof m.line === "string" && m.line ? m.line : null,
        released: dateOnly(m.created_at),
        maxInputTokens: positiveNumber(m.max_input_tokens),
        maxTokens: positiveNumber(m.max_tokens),
        lifecycle: lifecycleOf(m),
        detail: detailOf(m.capabilities, m.id),
    }));
}

// The expanded detail of a row: the model id (the main row shows only the display name), then four groups.
// effort and thinking: { state: "supported" | "not supported" | "unknown", items: [...] }.
// supported: [{ name, parts }] (parts are the supported sub-entries, for example server_tools.web_search).
// notSupported: [name], the capability groups the response marks { supported: false }.
export function detailOf(capabilities, modelId = null) {
    const effort = effortOf(capabilities);
    const thinking = thinkingOf(capabilities);
    const other = otherCapabilitiesOf(capabilities);
    return {
        modelId: typeof modelId === "string" && modelId ? modelId : null,
        effort: { state: effort.state, items: effort.levels },
        thinking: { state: thinking.state, items: thinking.types },
        supported: other.filter(o => o.supported).map(o => ({ name: o.name, parts: o.parts })),
        notSupported: other.filter(o => !o.supported).map(o => o.name),
    };
}

// The lines of the expanded detail, in order, as keys of detailOf's result. "Not supported" is left out
// when the model has no unsupported features (an empty line says nothing); "Supported features" always shows.
export const DETAIL_LINES = Object.freeze(["modelId", "effort", "thinking", "supported", "notSupported"]);

export function detailLinesOf(detail) {
    const notSupported = detail && Array.isArray(detail.notSupported) ? detail.notSupported : [];
    return DETAIL_LINES.filter(key => key !== "notSupported" || notSupported.length > 0);
}

// The whole table: { groups, count }. One group per model line: first the lines in LINE_ORDER,
// then any other line by its newest release (newest first, then by name), then the models that
// report no line. Within a group: newest release first; a model without a release date goes last;
// equal dates keep the response order. Version numbers are never parsed out of ids.
// Each group: { line, label, rows }. Nothing returned by the API is dropped.
export function buildModelsTable(specs) {
    const rows = modelRowsOf(specs);
    const byLine = new Map();
    for (const row of rows) {
        if (!byLine.has(row.line)) byLine.set(row.line, []);
        byLine.get(row.line).push(row);
    }
    const groups = [...byLine.entries()].map(([line, list]) => ({
        line,
        label: lineLabel(line),
        rows: [...list].sort(byReleaseDesc),
    }));
    groups.sort(byLineOrder);
    return { groups, count: rows.length };
}

// The heading text for a line: "opus" becomes "Opus".
export function lineLabel(line) {
    if (!line) return "No line reported";
    return line.charAt(0).toUpperCase() + line.slice(1);
}

// Expand state on the page: a Set of model ids that are open. Collapsed by default.
// Returns a new Set with the id toggled; the input is not changed.
export function toggleExpanded(expandedIds, id) {
    const next = new Set(expandedIds ?? []);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
}

export function isExpanded(expandedIds, id) {
    if (!expandedIds) return false;
    return Boolean(expandedIds.has(id));
}

// The empty state, from what the server says (never from the request buffer):
// { text, ways, buttonEnabled, connecting, status }. ways is a bulleted list under the text (may be empty),
// each item { label, text } with the label shown in bold. status is one quiet line under the button.
// "No credential" and "credential held" share the same text and bullets, so nothing jumps when the
// first prompt goes through the proxy: only the button (active once the server holds a credential from a
// forwarded request, "CredentialState", and no load is running) and the status line change.
// credentialHeld is null until the server's first CredentialState has arrived: then the page cannot know
// which state applies, so it shows only a quiet "Connecting..." (no bullets, no button) instead of guessing.
export const STATUS_WAITING = "Waiting for a request through the proxy.";
export const STATUS_READY = "Ready: uses the credentials from the most recent request.";

export function emptyStateOf({ credentialHeld = false, loading = false } = {}) {
    if (credentialHeld === null) {
        return { text: "Connecting...", ways: [], buttonEnabled: false, connecting: true, status: "" };
    }
    return {
        text: "No model data yet. Some ways to load it:",
        ways: [
            {
                label: "Claude Code CLI:",
                text: `send one prompt through the proxy, then click "${LOAD_BUTTON_LABEL}". Starting the CLI is not enough, because it sends no credentials until the first prompt.`,
            },
            {
                label: "Claude Desktop:",
                text: "restart it with the proxy as its gateway. It loads the model list by itself.",
            },
        ],
        buttonEnabled: Boolean(credentialHeld) && !loading,
        connecting: false,
        status: credentialHeld ? STATUS_READY : STATUS_WAITING,
    };
}

// The message for a failed load (the hub's result: { ok, status, reason }), or null on success.
// Says plainly what went wrong and points to the Claude Desktop route.
export function loadErrorText(result) {
    if (!result || typeof result !== "object") {
        return `Could not load the model list. Instead, ${DESKTOP_ROUTE}; it loads the model list itself.`;
    }
    if (result.ok) return null;
    const parts = [];
    if (typeof result.status === "number") parts.push(`HTTP ${result.status}`);
    const reason = typeof result.reason === "string" ? withoutTrailingDots(result.reason.trim()) : "";
    if (reason && reason !== `HTTP ${result.status}`) parts.push(reason);
    const why = parts.length ? `: ${parts.join(", ")}` : "";
    return `Could not load the model list${why}. Instead, ${DESKTOP_ROUTE}; it loads the model list itself.`;
}

// The text without the "." characters at its end (a plain loop, no regular expression).
function withoutTrailingDots(text) {
    let end = text.length;
    while (end > 0 && text[end - 1] === ".") end--;
    return text.slice(0, end);
}

function isSupported(value) {
    return Boolean(value && typeof value === "object" && value.supported === true);
}

function rank(level) {
    const i = EFFORT_ORDER.indexOf(level);
    return i >= 0 ? i : EFFORT_ORDER.length;
}

// Newest first; null dates last; equal dates keep their order (Array.prototype.sort is stable).
function byReleaseDesc(a, b) {
    if (a.released === b.released) return 0;
    if (a.released === null) return 1;
    if (b.released === null) return -1;
    return a.released < b.released ? 1 : -1;
}

function byLineOrder(a, b) {
    const ka = lineKey(a), kb = lineKey(b);
    if (ka.tier !== kb.tier) return ka.tier - kb.tier;
    if (ka.tier === 0) return ka.index - kb.index;
    if (ka.tier === 1) return byNewestReleaseThenLine(a, b);
    return 0;
}

// Two groups of other lines: the newest release first (rows[0] is a group's newest, a group without
// any date goes last), then by line name.
function byNewestReleaseThenLine(a, b) {
    return byReleaseDesc(a.rows[0], b.rows[0]) || compareText(a.line, b.line);
}

function compareText(x, y) {
    if (x < y) return -1;
    if (x > y) return 1;
    return 0;
}

// tier 0: a line in LINE_ORDER; tier 1: another line; tier 2: no line reported.
function lineKey(group) {
    if (group.line === null) return { tier: 2, index: 0 };
    const index = LINE_ORDER.indexOf(group.line);
    return index >= 0 ? { tier: 0, index } : { tier: 1, index: 0 };
}

function positiveNumber(n) {
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

function dateOnly(value) {
    if (typeof value !== "string" || !value) return null;
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(value);
    return m ? m[1] : null;
}
