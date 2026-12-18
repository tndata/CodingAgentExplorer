// Tests for the Models page's table model (CodingAgentExplorer/wwwroot/js/models-model.js).
// The input is shaped like the first page of GET /v1/models?limit=1000 as the server sends it
// ("ModelSpecs" over SignalR), plus the hub's result for "Load model overview".
// No app, no network, no API key.
//
//   node scripts/test-models.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import {
    buildModelsTable, CAPABILITY_TOOLTIPS, capabilityTooltip, DETAIL_LINES, detailLinesOf, detailOf, EFFORT_LABEL_TOOLTIP,
    stripVersionTag, THINKING_LABEL_TOOLTIP, THINKING_MODE_TOOLTIPS, thinkingModeTooltip, effortOf, emptyStateOf, isExpanded, LINE_ORDER, lineLabel,
    NOT_SUPPORTED_LABEL_TOOLTIP, STATUS_READY, STATUS_WAITING, SUPPORTED_LABEL_TOOLTIP,
    LOAD_BUTTON_LABEL, lifecycleOf, loadErrorText, modelRowsOf, otherCapabilitiesOf, supportedKeys,
    thinkingOf, toggleExpanded,
} from "../CodingAgentExplorer/wwwroot/js/models-model.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed++;
        console.log(`  FAIL  ${name}\n        ${err.message.split("\n").join("\n        ")}`);
    }
}

const yes = { supported: true };
const no = { supported: false };

// Effort keys in the API's (alphabetical) order, to check the display sort.
function caps({ effort = true, xhigh = true, thinking = true, disabled = true } = {}) {
    return {
        batch: yes,
        citations: no,
        context_management: { supported: true, clear_thinking_20251015: yes, clear_tool_uses_20250919: no, compact_20260112: yes },
        effort: effort
            ? { supported: true, high: yes, low: yes, max: yes, medium: yes, xhigh: xhigh ? yes : null }
            : { supported: false, high: no, low: no, max: no, medium: no, xhigh: null },
        image_input: yes,
        server_tools: { supported: true, code_execution: yes, web_search: yes },
        thinking: thinking
            ? { supported: true, types: { adaptive: yes, between_tools: yes, disabled: disabled ? yes : no, enabled: no } }
            : { supported: false, types: { adaptive: no, between_tools: no, disabled: yes, enabled: no } },
    };
}

const SPECS = {
    data: [
        {
            type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", line: "opus",
            created_at: "2026-09-21T00:00:00Z", max_input_tokens: 1000000, max_tokens: 128000,
            capabilities: caps(), lifecycle: "active", deprecated_at: null, retires_at: null,
        },
        {
            type: "model", id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", line: "haiku",
            created_at: "2026-10-01T00:00:00Z", max_input_tokens: 1000000, max_tokens: 128000,
            capabilities: caps({ effort: false, thinking: false }), lifecycle: "active",
        },
        {
            type: "model", id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5", line: "haiku",
            created_at: "2025-10-01T00:00:00Z", max_input_tokens: 200000, max_tokens: 64000,
            capabilities: caps({ xhigh: false }), lifecycle: "active",
        },
        {
            type: "model", id: "claude-opus-4-5-20251101", display_name: "Claude Opus 4.5", line: "opus",
            created_at: "2025-11-01T00:00:00Z", max_input_tokens: 200000, max_tokens: 64000,
            capabilities: caps(), lifecycle: "deprecated",
            deprecated_at: "2026-10-22T00:00:00Z", retires_at: "2027-01-22T00:00:00Z",
        },
        { type: "model", id: "claude-bare", display_name: "", capabilities: null },
    ],
    has_more: false,
    first_id: "claude-opus-5-5",
    last_id: "claude-bare",
};

console.log("models-model.js");

test("supportedKeys: only { supported: true }, in response order, 'supported' itself left out", () => {
    assert.deepEqual(supportedKeys({ supported: true, b: yes, a: no, c: null, d: yes }), ["b", "d"]);
    assert.deepEqual(supportedKeys(null), []);
});

test("effortOf: levels sorted low to max, missing xhigh left out", () => {
    assert.deepEqual(effortOf(caps()), { state: "supported", levels: ["low", "medium", "high", "xhigh", "max"] });
    assert.deepEqual(effortOf(caps({ xhigh: false })).levels, ["low", "medium", "high", "max"]);
});

test("effortOf: a level not known to the page is still listed, last", () => {
    const c = { effort: { supported: true, turbo: yes, low: yes } };
    assert.deepEqual(effortOf(c).levels, ["low", "turbo"]);
});

test("effortOf: not supported, and unknown when capabilities are missing", () => {
    assert.deepEqual(effortOf(caps({ effort: false })), { state: "not supported", levels: [] });
    assert.deepEqual(effortOf(null), { state: "unknown", levels: [] });
    assert.deepEqual(effortOf({}), { state: "unknown", levels: [] });
});

test("thinkingOf: types as reported, live data wins (disabled listed when reported)", () => {
    assert.deepEqual(thinkingOf(caps()), { state: "supported", types: ["adaptive", "between_tools", "disabled"] });
    assert.deepEqual(thinkingOf(caps({ disabled: false })).types, ["adaptive", "between_tools"]);
    const off = thinkingOf(caps({ thinking: false }));
    assert.equal(off.state, "not supported");
    assert.deepEqual(off.types, ["disabled"]);
    assert.deepEqual(thinkingOf(null), { state: "unknown", types: [] });
});

test("otherCapabilitiesOf: every other group, with supported parts", () => {
    const other = otherCapabilitiesOf(caps());
    assert.deepEqual(other.map(o => o.name), ["batch", "citations", "context_management", "image_input", "server_tools"]);
    assert.deepEqual(other.find(o => o.name === "citations"), { name: "citations", supported: false, parts: [] });
    assert.deepEqual(other.find(o => o.name === "context_management").parts, ["clear_thinking_20251015", "compact_20260112"]);
    assert.deepEqual(other.find(o => o.name === "server_tools").parts, ["code_execution", "web_search"]);
    assert.deepEqual(otherCapabilitiesOf(null), []);
});

test("lifecycleOf: stage and dates", () => {
    assert.deepEqual(lifecycleOf(SPECS.data[3]), { stage: "deprecated", deprecatedAt: "2026-10-22", retiresAt: "2027-01-22" });
    assert.deepEqual(lifecycleOf(SPECS.data[0]), { stage: "active", deprecatedAt: null, retiresAt: null });
    assert.deepEqual(lifecycleOf({}), { stage: null, deprecatedAt: null, retiresAt: null });
});

test("modelRowsOf: one row per model, response order, values from the response", () => {
    const rows = modelRowsOf(SPECS);
    assert.deepEqual(rows.map(r => r.id), SPECS.data.map(m => m.id));
    const opus = rows[0];
    assert.equal(opus.displayName, "Claude Opus 5.5");
    assert.equal(opus.line, "opus");
    assert.equal(opus.released, "2026-09-21");
    assert.equal(opus.maxInputTokens, 1000000);
    assert.equal(opus.maxTokens, 128000);
    assert.equal(rows[2].maxInputTokens, 200000);
    assert.equal(rows[2].maxTokens, 64000);
    const bare = rows[4];
    assert.equal(bare.displayName, "claude-bare");
    assert.equal(bare.line, null);
    assert.equal(bare.released, null);
    assert.equal(bare.maxInputTokens, null);
    assert.equal(bare.detail.effort.state, "unknown");
    assert.equal(bare.lifecycle.stage, null);
});

test("modelRowsOf: the main row has only the five columns' data plus the detail (no effort, thinking or other columns, no buffer data)", () => {
    const row = modelRowsOf(SPECS)[0];
    assert.deepEqual(Object.keys(row).sort(), [
        "detail", "displayName", "id", "lifecycle", "line", "maxInputTokens", "maxTokens", "released",
    ]);
    for (const gone of ["effort", "thinking", "other"]) assert.equal(gone in row, false, gone);
});

test("detailOf: four groups, effort and thinking as chips, supported and not supported features", () => {
    const d = detailOf(caps());
    assert.deepEqual(Object.keys(d), ["modelId", "effort", "thinking", "supported", "notSupported"]);
    assert.equal(d.modelId, null);
    assert.deepEqual(d.effort, { state: "supported", items: ["low", "medium", "high", "xhigh", "max"] });
    assert.deepEqual(d.thinking, { state: "supported", items: ["adaptive", "between_tools", "disabled"] });
    assert.deepEqual(d.supported.map(o => o.name), ["batch", "context_management", "image_input", "server_tools"]);
    assert.deepEqual(d.supported.find(o => o.name === "server_tools").parts, ["code_execution", "web_search"]);
    assert.deepEqual(d.notSupported, ["citations"]);
});

test("detailOf: a capability the model lacks says not supported; missing capabilities say unknown", () => {
    const d = detailOf(caps({ effort: false, thinking: false }));
    assert.deepEqual(d.effort, { state: "not supported", items: [] });
    assert.equal(d.thinking.state, "not supported");
    const none = detailOf(null);
    assert.deepEqual(none, {
        modelId: null, effort: { state: "unknown", items: [] }, thinking: { state: "unknown", items: [] }, supported: [], notSupported: [],
    });
});

test("detail lines: all five in order when the model has unsupported features", () => {
    assert.deepEqual(DETAIL_LINES, ["modelId", "effort", "thinking", "supported", "notSupported"]);
    assert.deepEqual(detailLinesOf(detailOf(caps())), ["modelId", "effort", "thinking", "supported", "notSupported"]);
});

test("detail lines: \"Not supported\" is hidden when nothing is unsupported; \"Supported features\" always shows", () => {
    const allYes = { batch: yes, citations: yes };
    assert.deepEqual(detailOf(allYes).notSupported, []);
    assert.deepEqual(detailLinesOf(detailOf(allYes)), ["modelId", "effort", "thinking", "supported"]);
    // No capabilities at all: Supported features still shows (as "none reported"), Not supported does not.
    assert.deepEqual(detailLinesOf(detailOf(null)), ["modelId", "effort", "thinking", "supported"]);
    assert.deepEqual(detailLinesOf(null), ["modelId", "effort", "thinking", "supported"]);
});

test("model id: shown in the expanded detail (the main row shows only the display name)", () => {
    const rows = modelRowsOf(SPECS);
    assert.equal(rows[2].detail.modelId, "claude-haiku-4-5-20251001");
    assert.equal(rows[2].displayName, "Claude Haiku 4.5");
    assert.equal(rows[4].detail.modelId, "claude-bare");
    assert.equal(detailOf(caps(), "claude-opus-5-5").modelId, "claude-opus-5-5");
    assert.equal(detailOf(caps(), "").modelId, null);
});

test("a deprecated model gets the same row as any other: its own id, a full detail, and it expands", () => {
    const t = buildModelsTable(SPECS);
    const row = t.groups[0].rows.find(r => r.id === "claude-opus-4-5-20251101");
    assert.ok(row, "deprecated row present in its line group");
    assert.equal(row.lifecycle.stage, "deprecated");
    assert.deepEqual(Object.keys(row).sort(), Object.keys(t.groups[0].rows[0]).sort());
    assert.deepEqual(row.detail, detailOf(caps(), "claude-opus-4-5-20251101"));
    const open = toggleExpanded(new Set(), row.id);
    assert.equal(isExpanded(open, row.id), true);
    assert.equal(isExpanded(toggleExpanded(open, row.id), row.id), false);
});

test("LINE_ORDER: the only built-in order", () => {
    assert.deepEqual(LINE_ORDER, ["fable", "opus", "sonnet", "haiku"]);
});

test("lineLabel: capitalised, and a label for no line", () => {
    assert.equal(lineLabel("opus"), "Opus");
    assert.equal(lineLabel("fable"), "Fable");
    assert.equal(lineLabel(null), "No line reported");
});

test("buildModelsTable: groups in line order, newest release first in each group, count of all models", () => {
    const t = buildModelsTable(SPECS);
    assert.deepEqual(Object.keys(t), ["groups", "count"]);
    assert.equal(t.count, 5);
    assert.deepEqual(t.groups.map(g => g.line), ["opus", "haiku", null]);
    assert.deepEqual(t.groups.map(g => g.label), ["Opus", "Haiku", "No line reported"]);
    assert.deepEqual(t.groups[0].rows.map(r => r.id), ["claude-opus-5-5", "claude-opus-4-5-20251101"]);
    assert.deepEqual(t.groups[1].rows.map(r => r.id), ["claude-haiku-5-5", "claude-haiku-4-5-20251001"]);
    assert.deepEqual(t.groups[2].rows.map(r => r.id), ["claude-bare"]);
});

test("buildModelsTable: fable, opus, sonnet, haiku, then unknown lines by newest release, then no line; nothing dropped", () => {
    const m = (id, line, created_at) => ({ type: "model", id, display_name: id, line, created_at });
    const specs = { data: [
        m("h1", "haiku", "2026-01-01T00:00:00Z"),
        m("x-old", "xenon", "2025-01-01T00:00:00Z"),
        m("s1", "sonnet", "2026-02-01T00:00:00Z"),
        m("nl", null, "2026-12-01T00:00:00Z"),
        m("a-new", "aurora", "2026-11-01T00:00:00Z"),
        m("o1", "opus", "2026-03-01T00:00:00Z"),
        m("f1", "fable", "2025-06-01T00:00:00Z"),
        m("x-new", "xenon", "2026-12-15T00:00:00Z"),
    ] };
    const t = buildModelsTable(specs);
    assert.deepEqual(t.groups.map(g => g.line), ["fable", "opus", "sonnet", "haiku", "xenon", "aurora", null]);
    assert.deepEqual(t.groups[4].rows.map(r => r.id), ["x-new", "x-old"]);
    assert.equal(t.groups.reduce((n, g) => n + g.rows.length, 0), specs.data.length);
    assert.equal(t.count, specs.data.length);
});

test("buildModelsTable: no version parsing; equal dates keep response order, a missing date goes last", () => {
    const m = (id, created_at) => ({ type: "model", id, display_name: id, line: "opus", created_at });
    const specs = { data: [
        m("claude-opus-9", null),
        m("claude-opus-1-b", "2026-05-01T00:00:00Z"),
        m("claude-opus-1-a", "2026-05-01T00:00:00Z"),
        m("claude-opus-2", "2026-06-01T00:00:00Z"),
    ] };
    assert.deepEqual(buildModelsTable(specs).groups[0].rows.map(r => r.id),
        ["claude-opus-2", "claude-opus-1-b", "claude-opus-1-a", "claude-opus-9"]);
});

test("buildModelsTable: nothing captured gives no groups", () => {
    for (const specs of [null, undefined, {}, { data: [] }]) {
        const t = buildModelsTable(specs);
        assert.deepEqual(t.groups, []);
        assert.equal(t.count, 0);
    }
});

test("expand state: collapsed by default, toggles per id, input not changed", () => {
    const none = new Set();
    assert.equal(isExpanded(none, "claude-opus-5-5"), false);
    assert.equal(isExpanded(null, "claude-opus-5-5"), false);
    const one = toggleExpanded(none, "claude-opus-5-5");
    assert.equal(none.size, 0);
    assert.equal(isExpanded(one, "claude-opus-5-5"), true);
    assert.equal(isExpanded(one, "claude-haiku-5-5"), false);
    const two = toggleExpanded(one, "claude-haiku-5-5");
    assert.deepEqual([...two].sort(), ["claude-haiku-5-5", "claude-opus-5-5"]);
    const back = toggleExpanded(two, "claude-opus-5-5");
    assert.deepEqual([...back], ["claude-haiku-5-5"]);
    assert.deepEqual([...toggleExpanded(undefined, "a")], ["a"]);
});

test("button label", () => {
    assert.equal(LOAD_BUTTON_LABEL, "Load model overview");
});

test("emptyStateOf: no state before the first server message (CredentialState): only a quiet Connecting..., no bullets, no button, no status line", () => {
    for (const s of [emptyStateOf({ credentialHeld: null }), emptyStateOf({ credentialHeld: null, loading: true })]) {
        assert.deepEqual(s, { text: "Connecting...", ways: [], buttonEnabled: false, connecting: true, status: "" });
    }
});

const EMPTY_TEXT = "No model data yet. Some ways to load it:";
const EMPTY_WAYS = [
    {
        label: "Claude Code CLI:",
        text: 'send one prompt through the proxy, then click "Load model overview". Starting the CLI is not enough, because it sends no credentials until the first prompt.',
    },
    {
        label: "Claude Desktop:",
        text: "restart it with the proxy as its gateway. It loads the model list by itself.",
    },
];

test("status lines", () => {
    assert.equal(STATUS_WAITING, "Waiting for a request through the proxy.");
    assert.equal(STATUS_READY, "Ready: uses the credentials from the most recent request.");
});

test("emptyStateOf: no credential held, button greyed out, intro plus one bullet for the CLI and one for Claude Desktop, waiting status", () => {
    for (const s of [emptyStateOf(), emptyStateOf({ credentialHeld: false }), emptyStateOf({ credentialHeld: false, loading: true })]) {
        assert.deepEqual(s, { text: EMPTY_TEXT, ways: EMPTY_WAYS, buttonEnabled: false, connecting: false, status: STATUS_WAITING });
    }
});

test("emptyStateOf: credential held, same text and bullets, button active, ready status", () => {
    assert.deepEqual(emptyStateOf({ credentialHeld: true }),
        { text: EMPTY_TEXT, ways: EMPTY_WAYS, buttonEnabled: true, connecting: false, status: STATUS_READY });
});

test("emptyStateOf: no credential and credential held differ only in the button and the status line (nothing jumps)", () => {
    const { buttonEnabled: b1, status: s1, ...without } = emptyStateOf({ credentialHeld: false });
    const { buttonEnabled: b2, status: s2, ...held } = emptyStateOf({ credentialHeld: true });
    assert.deepEqual(without, held);
    assert.notEqual(b1, b2);
    assert.notEqual(s1, s2);
});

test("emptyStateOf: button greyed out while a load runs, status stays ready", () => {
    const s = emptyStateOf({ credentialHeld: true, loading: true });
    assert.equal(s.buttonEnabled, false);
    assert.equal(s.status, STATUS_READY);
});

test("loadErrorText: success gives no message", () => {
    assert.equal(loadErrorText({ ok: true, status: 200, reason: null, modelCount: 14 }), null);
});

test("loadErrorText: status and reason, then the Desktop route", () => {
    const text = loadErrorText({ ok: false, status: 401, reason: "authentication_error: OAuth authentication is currently not supported." });
    assert.equal(text, "Could not load the model list: HTTP 401, authentication_error: OAuth authentication is currently not supported. Instead, restart Claude Desktop through the proxy; it loads the model list itself.");
});

test("loadErrorText: a bare status is not repeated, a network failure has no status", () => {
    assert.match(loadErrorText({ ok: false, status: 302, reason: "HTTP 302" }), /^Could not load the model list: HTTP 302\. Instead/);
    assert.match(loadErrorText({ ok: false, status: null, reason: "Could not reach the upstream: refused" }), /^Could not load the model list: Could not reach the upstream: refused\. Instead/);
});

test("loadErrorText: no result at all (hub call failed)", () => {
    assert.match(loadErrorText(undefined), /^Could not load the model list\. Instead, restart Claude Desktop/);
});


// ---------- Tooltips ----------

test("stripVersionTag: a trailing 8-digit date or version tag is removed, nothing else", () => {
    assert.equal(stripVersionTag("clear_tool_uses_20250919"), "clear_tool_uses");
    assert.equal(stripVersionTag("compact_20260112"), "compact");
    assert.equal(stripVersionTag("some_tool_v2"), "some_tool");
    assert.equal(stripVersionTag("web_search"), "web_search");
    assert.equal(stripVersionTag("tool_2025"), "tool_2025");
    assert.equal(stripVersionTag("20250919"), "20250919");
});

test("capabilityTooltip: explanation plus 'Includes:' from the API's supported sub-entries, dates stripped", () => {
    const cm = otherCapabilitiesOf(caps()).find(o => o.name === "context_management");
    const text = capabilityTooltip(cm.name, cm.parts);
    assert.equal(text, `${CAPABILITY_TOOLTIPS.context_management}\nIncludes: clear thinking, compact`);
    assert.doesNotMatch(text, /\d{8}/);
    // Sub-entry names come from the data, not from a list in the page.
    assert.equal(capabilityTooltip("context_management", ["brand_new_strategy_20270101"]),
        `${CAPABILITY_TOOLTIPS.context_management}\nIncludes: brand new strategy`);
    // Two versions of the same entry are named once.
    assert.match(capabilityTooltip("server_tools", ["web_search", "code_execution_20250825", "code_execution_20260120"]),
        /\nIncludes: web search, code execution$/);
});

test("capabilityTooltip: no sub-entries gives the explanation alone", () => {
    assert.equal(capabilityTooltip("batch", []), CAPABILITY_TOOLTIPS.batch);
    assert.equal(capabilityTooltip("citations"), CAPABILITY_TOOLTIPS.citations);
});

test("capabilityTooltip: a key without an entry has no tooltip, even with sub-entries", () => {
    assert.equal(capabilityTooltip("teleportation", []), null);
    assert.equal(capabilityTooltip("teleportation", ["beam_20270101"]), null);
    assert.equal(capabilityTooltip("toString"), null);
    assert.equal(capabilityTooltip("__proto__"), null);
});

test("capability tooltips: one per key in the Models API reference, one line each, no dates, no em dash", () => {
    assert.deepEqual(Object.keys(CAPABILITY_TOOLTIPS).sort(), [
        "async_tools", "batch", "citations", "code_execution", "context_management",
        "image_input", "pdf_input", "server_tools", "structured_outputs",
    ]);
    for (const text of [...Object.values(CAPABILITY_TOOLTIPS), ...Object.values(THINKING_MODE_TOOLTIPS),
        EFFORT_LABEL_TOOLTIP, THINKING_LABEL_TOOLTIP, SUPPORTED_LABEL_TOOLTIP, NOT_SUPPORTED_LABEL_TOOLTIP]) {
        assert.ok(text.length > 0 && !text.includes("\n") && !/\d{8}/.test(text) && !text.includes("\u2014"), text);
    }
    // Every capability chip in the test data has a tooltip.
    for (const o of otherCapabilitiesOf(caps())) assert.ok(capabilityTooltip(o.name, o.parts), o.name);
});

test("thinkingModeTooltip: one per mode the API documents, none for an unknown mode", () => {
    for (const mode of ["adaptive", "enabled", "disabled", "between_tools"]) {
        assert.equal(thinkingModeTooltip(mode), THINKING_MODE_TOOLTIPS[mode]);
        assert.ok(thinkingModeTooltip(mode));
    }
    assert.equal(thinkingModeTooltip("telepathic"), null);
    assert.equal(thinkingModeTooltip("constructor"), null);
});

test("effort and thinking labels: one tooltip each; effort says levels are relative to each model", () => {
    assert.match(EFFORT_LABEL_TOOLTIP, /output_config\.effort/);
    assert.match(EFFORT_LABEL_TOOLTIP, /relative to each model/);
    assert.match(THINKING_LABEL_TOOLTIP, /thinking\.type/);
});

test("supported and not supported labels: plain wording, no API field names", () => {
    assert.equal(SUPPORTED_LABEL_TOOLTIP, "Features this model supports. Hover a name for what it is.");
    assert.equal(NOT_SUPPORTED_LABEL_TOOLTIP, "Features this model does not support. Hover a name for what it is.");
    for (const text of [SUPPORTED_LABEL_TOOLTIP, NOT_SUPPORTED_LABEL_TOOLTIP]) {
        assert.doesNotMatch(text, /capabilities|supported: false|[{}]/);
    }
});


test("lifecycleOf and isExpanded: missing and odd inputs (pinned before the optional-chaining change)", () => {
    const none = { stage: null, deprecatedAt: null, retiresAt: null };
    for (const model of [null, undefined, 0, "", false, NaN]) assert.deepEqual(lifecycleOf(model), none);
    assert.deepEqual(lifecycleOf({ lifecycle: "", deprecated_at: 5, retires_at: "" }), none);
    assert.deepEqual(lifecycleOf({ lifecycle: 3, deprecated_at: "2026-10-22T00:00:00Z", retires_at: "soon" }), { stage: null, deprecatedAt: "2026-10-22", retiresAt: null });
    for (const ids of [null, undefined, 0, "", false, NaN]) assert.equal(isExpanded(ids, "x"), false);
    assert.equal(isExpanded(new Set(["x"]), "x"), true);
});

test("loadErrorText: trailing dots and spaces on the reason (pinned before the regex change)", () => {
    const why = (reason, status = 400) => loadErrorText({ ok: false, status, reason }).replace(/ Instead, .*$/, "");
    assert.equal(why("Bad request."), "Could not load the model list: HTTP 400, Bad request.");
    assert.equal(why("Bad request..."), "Could not load the model list: HTTP 400, Bad request.");
    assert.equal(why("  spaced out.  "), "Could not load the model list: HTTP 400, spaced out.");
    assert.equal(why("a.b. ."), "Could not load the model list: HTTP 400, a.b. .");
    assert.equal(why("..."), "Could not load the model list: HTTP 400.");
    assert.equal(why("."), "Could not load the model list: HTTP 400.");
    assert.equal(why(""), "Could not load the model list: HTTP 400.");
    assert.equal(why("HTTP 302.", 302), "Could not load the model list: HTTP 302.");
    assert.equal(why("no dot"), "Could not load the model list: HTTP 400, no dot.");
    assert.equal(why(42), "Could not load the model list: HTTP 400.");
    assert.equal(why("ends with dots...", null), "Could not load the model list: ends with dots.");
});

test("capabilityTooltip: underscores in every part become spaces (pinned before replaceAll)", () => {
    const key = Object.keys(CAPABILITY_TOOLTIPS)[0];
    const text = CAPABILITY_TOOLTIPS[key];
    assert.equal(capabilityTooltip(key, ["a_b_c", "__x__", "web_search_20250305", "plain", "a_b_c", "", null]), `${text}\nIncludes: a b c,   x  , web search, plain`);
});

test("buildModelsTable: line order with ties, missing dates and mixed tiers (pinned before the byLineOrder split)", () => {
    const m = (id, line, created_at) => ({ type: "model", id, line, created_at });
    const specs = { data: [
        m("none1", null, "2027-01-01T00:00:00Z"),
        m("zeta1", "zeta", null),
        m("beta1", "beta", "2026-05-01T00:00:00Z"),
        m("alpha1", "alpha", "2026-05-01T00:00:00Z"),
        m("gamma1", "gamma", "2026-06-01T00:00:00Z"),
        m("eta1", "eta", null),
        m("haiku1", "haiku", null),
        m("opus1", "opus", "2020-01-01T00:00:00Z"),
        m("Upper1", "Alpha", "2026-05-01T00:00:00Z"),
        m("beta0", "beta", null),
    ] };
    const t = buildModelsTable(specs);
    // Known lines in LINE_ORDER (dates ignored), then other lines by newest release, equal dates by
    // name (code-unit order, so "Alpha" before "alpha"), lines without any date last by name, then no line.
    assert.deepEqual(t.groups.map(g => g.line), ["opus", "haiku", "gamma", "Alpha", "alpha", "beta", "eta", "zeta", null]);
    assert.deepEqual(t.groups.find(g => g.line === "beta").rows.map(r => r.id), ["beta1", "beta0"]);
    const one = buildModelsTable({ data: [m("x1", "xenon", "2026-01-01T00:00:00Z"), m("x2", "xenon", "2026-02-01T00:00:00Z")] });
    assert.deepEqual(one.groups.map(g => [g.line, g.rows.map(r => r.id)]), [["xenon", ["x2", "x1"]]]);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
