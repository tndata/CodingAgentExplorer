// Tests for the Conversation View's agent attribution and labels (CodingAgentExplorer/wwwroot/js/agents.js).
// Hand-made requests shaped like real Claude Code traffic (CLI and Claude Desktop, with and without
// CLAUDE_CODE_GATEWAY_HINT_HEADERS). No app, no network, no API key.
//
//   node scripts/test-agents.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import {
    FILTER_ALL, FILTER_MAIN, FILTER_UNKNOWN,
    attributeRequest, buildAgentEntries, extractReturns, extractSpawns, filterValueForAgent, filterValueOf,
    getHeader, hasSubagentBillingFlag, isMessageRequest, isSideRequest, matchesAgentFilter, sessionIdOf, subagentLabel,
} from "../CodingAgentExplorer/wwwroot/js/agents.js";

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

// ---------- Builders ----------

const AGENT_A = "a43044fde4b2bc293"; // list files
const AGENT_B = "a852c6bfa4c4e8340"; // .NET SDKs
const SESSION = "11111111-2222-3333-4444-555555555555";
const PROMPT = "843ca507-de20-42a0-8578-1f4712a4dd82";

let nextId = 1;
let clock = Date.parse("2026-12-17T10:40:14Z");

function billing(entrypoint, subagent) {
    return `x-anthropic-billing-header: cc_version=2.1.351.11a; cc_entrypoint=${entrypoint};${subagent ? " cc_is_subagent=true;" : ""}`;
}

function cliHeaders({ hints = false, agentId = null, cls = null, entrypoint = "cli" } = {}) {
    const ua = entrypoint === "cli"
        ? "claude-cli/2.1.351 (external, cli)"
        : "claude-cli/2.1.347 (external, claude-desktop-3p, agent-sdk/0.3.347)";
    const h = { "User-Agent": ua, "x-app": "cli", "X-Claude-Code-Session-Id": SESSION, "x-api-key": "[REDACTED]" };
    if (agentId) h["x-claude-code-agent-id"] = agentId;
    if (hints) {
        h["x-claude-code-request-class"] = cls || (agentId ? "subagent" : "main");
        if (agentId) h["x-claude-code-agent-type"] = "Explore";
        if (cls !== "auxiliary") h["x-claude-code-prompt-id"] = PROMPT;
    }
    return h;
}

function request({ headers, body, path = "/v1/messages?beta=true", method = "POST", ms = 1000 }) {
    clock += ms;
    return {
        id: `r${nextId++}`,
        timestamp: new Date(clock).toISOString(),
        method,
        path,
        requestHeaders: headers,
        requestBody: body === undefined ? undefined : JSON.stringify(body),
    };
}

function systemBlocks(entrypoint, subagent) {
    return [
        { type: "text", text: billing(entrypoint, subagent) },
        { type: "text", text: subagent ? "You are a Claude agent, built on Anthropic's Claude Agent SDK." : "You are Claude Code, Anthropic's official CLI for Claude." },
    ];
}

const spawnAssistant = {
    role: "assistant",
    content: [
        { type: "text", text: "Starting both agents." },
        { type: "tool_use", id: "toolu_A", name: "Agent", caller: { type: "direct" }, input: { description: "List folder files", subagent_type: "Explore", prompt: "List the files." } },
        { type: "tool_use", id: "toolu_B", name: "Agent", caller: { type: "direct" }, input: { description: "Check installed .NET SDKs", subagent_type: "Explore", prompt: "Run dotnet --list-sdks." } },
    ],
};

function launchResult(toolUseId, agentId, asArray = true) {
    const text = `Async agent launched successfully.\nagentId: ${agentId} (internal ID, do not mention to the user)\noutput_file: C:\\Temp\\tasks\\${agentId}.output`;
    return { type: "tool_result", tool_use_id: toolUseId, content: asArray ? [{ type: "text", text }] : text };
}

function mainSpawnTurn(opts = {}) {
    return request({
        headers: cliHeaders(opts),
        body: { model: "claude-sonnet-5-5", system: systemBlocks(opts.entrypoint || "cli", false), messages: [{ role: "user", content: "Start two Explore subagents in parallel." }] },
    });
}

function mainAfterLaunch(opts = {}, { asArray = true, only = null } = {}) {
    const results = [launchResult("toolu_A", AGENT_A, asArray), launchResult("toolu_B", AGENT_B, asArray)]
        .filter(r => !only || r.tool_use_id === only);
    return request({
        headers: cliHeaders(opts),
        body: {
            model: "claude-sonnet-5-5",
            system: systemBlocks(opts.entrypoint || "cli", false),
            messages: [
                { role: "user", content: "Start two Explore subagents in parallel." },
                { role: "system", content: "Environment block" },
                spawnAssistant,
                { role: "user", content: results },
            ],
        },
    });
}

function subagentTurn(agentId, opts = {}) {
    return request({
        headers: cliHeaders({ ...opts, agentId }),
        body: {
            model: "claude-sonnet-5-5",
            system: [...systemBlocks(opts.entrypoint || "cli", true), { type: "text", text: "You are a file search specialist for Claude Code" }],
            messages: [{ role: "user", content: [{ type: "text", text: "List the files." }] }],
            tools: [{ name: "SubagentHandback" }],
        },
    });
}

function suggestion(opts = {}) {
    return request({
        headers: cliHeaders({ ...opts, cls: opts.hints ? "auxiliary" : null }),
        body: {
            model: "claude-sonnet-5-5",
            system: systemBlocks(opts.entrypoint || "cli", false),
            messages: [{ role: "user", content: "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]" }],
        },
    });
}

function cliTitle(opts = {}) {
    return request({
        headers: cliHeaders({ ...opts, cls: opts.hints ? "auxiliary" : null }),
        body: {
            model: "claude-haiku-5-5",
            system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.351.22a; cc_entrypoint=cli;" }, { type: "text", text: "You are naming a coding session so the user can pick it out of a long list of sessions." }],
            tools: [],
            messages: [{ role: "user", content: "<session>Start two Explore subagents</session>" }],
            output_config: { format: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } } },
        },
    });
}

function desktopAppTitle() {
    return request({
        path: "/v1/messages",
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Claude/19.28495.1 Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36 MSIX", "Sec-Fetch-Mode": "no-cors" },
        body: {
            model: "claude-haiku-5-5",
            max_tokens: 2248,
            system: "You write short session titles. Reply with only the tagged fields the prompt asks for.",
            messages: [{ role: "user", content: "Write a <title> and a <branch>. <description>Start two Explore subagents</description>" }],
        },
    });
}

function countTokens(opts = {}) {
    return request({
        path: "/v1/messages/count_tokens?beta=true",
        headers: cliHeaders(opts),
        body: { model: "claude-sonnet-5-5", messages: [{ role: "user", content: "foo" }], tools: [{ name: "Read" }] },
    });
}

// The two-subagent run from the 2026-12-17 captures, in arrival order.
function twoSubagentRun(opts = {}) {
    const title = opts.entrypoint === "claude-desktop-3p" ? desktopAppTitle() : cliTitle(opts);
    const spawn = mainSpawnTurn(opts);
    const subA1 = subagentTurn(AGENT_A, opts);
    const subB1 = subagentTurn(AGENT_B, opts);
    const running = mainAfterLaunch(opts);
    const sugg1 = suggestion(opts);
    const subA2 = subagentTurn(AGENT_A, opts);
    const subB2 = subagentTurn(AGENT_B, opts);
    const report = mainAfterLaunch(opts);
    return { all: [title, spawn, subA1, subB1, running, sugg1, subA2, subB2, report], title, spawn, subA1, subB1, running, sugg1, subA2, subB2, report };
}

const values = (entries) => entries.map(e => e.value);
const labels = (entries) => entries.map(e => e.label);

// ---------- Tests ----------

console.log("agents.js");

test("getHeader ignores case and handles missing headers", () => {
    assert.equal(getHeader({ "X-Claude-Code-Agent-Id": "abc" }, "x-claude-code-agent-id"), "abc");
    assert.equal(getHeader({}, "x-claude-code-agent-id"), null);
    assert.equal(getHeader(undefined, "x-claude-code-agent-id"), null);
});

test("agent-id header means that subagent (any header case)", () => {
    const req = request({ headers: { "X-CLAUDE-CODE-AGENT-ID": AGENT_A }, body: { system: systemBlocks("cli", true), messages: [] } });
    assert.deepEqual(attributeRequest(req), { thread: "subagent", agentId: AGENT_A });
    assert.equal(filterValueOf(req), filterValueForAgent(AGENT_A));
});

test("no agent-id header and no billing flag means main thread", () => {
    assert.deepEqual(attributeRequest(mainSpawnTurn()), { thread: "main" });
});

test("billing flag without agent-id header means Subagent (unknown)", () => {
    const req = request({ headers: cliHeaders(), body: { system: systemBlocks("cli", true), messages: [] } });
    assert.equal(hasSubagentBillingFlag(req), true);
    assert.deepEqual(attributeRequest(req), { thread: "subagent", agentId: null });
    assert.equal(filterValueOf(req), FILTER_UNKNOWN);
});

test("billing flag is read from system[0] only, also as a plain string", () => {
    const inUserText = request({ headers: cliHeaders(), body: { system: systemBlocks("cli", false), messages: [{ role: "user", content: "what does cc_is_subagent=true mean?" }] } });
    assert.equal(hasSubagentBillingFlag(inUserText), false);
    const asString = request({ headers: cliHeaders(), body: { system: billing("cli", true), messages: [] } });
    assert.equal(hasSubagentBillingFlag(asString), true);
    const later = request({ headers: cliHeaders(), body: { system: [{ type: "text", text: billing("cli", false) }, { type: "text", text: "cc_is_subagent=true" }], messages: [] } });
    assert.equal(hasSubagentBillingFlag(later), false);
});

test("body that is missing or not JSON is main thread, not an error", () => {
    assert.deepEqual(attributeRequest(request({ headers: cliHeaders(), body: undefined })), { thread: "main" });
    const broken = { id: "x", timestamp: new Date().toISOString(), method: "POST", path: "/v1/messages", requestHeaders: {}, requestBody: "{not json cc_is_subagent=true" };
    assert.deepEqual(attributeRequest(broken), { thread: "main" });
});

test("side requests (suggestion, CLI title, Desktop app title) are main thread", () => {
    for (const req of [suggestion(), suggestion({ hints: true }), cliTitle(), cliTitle({ hints: true }), desktopAppTitle()]) {
        assert.equal(filterValueOf(req), FILTER_MAIN, req.requestBody.slice(0, 80));
    }
});

test("hint headers do not change attribution", () => {
    assert.equal(filterValueOf(mainSpawnTurn({ hints: true })), FILTER_MAIN);
    assert.equal(filterValueOf(subagentTurn(AGENT_B, { hints: true })), filterValueForAgent(AGENT_B));
});

test("extractSpawns joins Agent tool_use to tool_result agentId (array and string content)", () => {
    for (const asArray of [true, false]) {
        const spawns = extractSpawns(mainAfterLaunch({}, { asArray }));
        assert.deepEqual(spawns, [
            { agentId: AGENT_A, toolUseId: "toolu_A", subagentType: "Explore", description: "List folder files" },
            { agentId: AGENT_B, toolUseId: "toolu_B", subagentType: "Explore", description: "Check installed .NET SDKs" },
        ]);
    }
});

test("extractSpawns ignores non-Agent tools, unmatched results and results without agentId", () => {
    const body = {
        messages: [
            { role: "assistant", content: [
                { type: "tool_use", id: "t1", name: "Bash", input: { description: "agentId: fake" } },
                { type: "tool_use", id: "t2", name: "Agent", input: { description: "Failed one", subagent_type: "Explore" } },
            ] },
            { role: "user", content: [
                { type: "tool_result", tool_use_id: "t1", content: "agentId: a000000000000000b" },
                { type: "tool_result", tool_use_id: "t2", is_error: true, content: "Error: could not start agent" },
                { type: "tool_result", tool_use_id: "t9", content: "agentId: a111111111111111c" },
            ] },
        ],
    };
    assert.deepEqual(extractSpawns(request({ headers: cliHeaders(), body })), []);
    assert.deepEqual(extractSpawns(request({ headers: cliHeaders(), body: undefined })), []);
});

test("subagentLabel formats and fallbacks", () => {
    assert.equal(subagentLabel(1, AGENT_A, { subagentType: "Explore", description: "List folder files" }), "#1 Explore: List folder files");
    assert.equal(subagentLabel(2, AGENT_B, null), "#2 Subagent a852c6bf");
    assert.equal(subagentLabel(3, AGENT_B, { subagentType: "", description: "Do it" }), "#3 Subagent: Do it");
    assert.equal(subagentLabel(4, AGENT_B, { subagentType: "Explore", description: "" }), "#4 Explore a852c6bf");
});

test("empty buffer gives All and Main thread only", () => {
    const entries = buildAgentEntries([]);
    assert.deepEqual(values(entries), [FILTER_ALL, FILTER_MAIN]);
    assert.deepEqual(labels(entries), ["All", "Main thread"]);
});

test("main thread only (no subagents) gives All and Main thread only", () => {
    assert.deepEqual(values(buildAgentEntries([cliTitle(), mainSpawnTurn(), suggestion()])), [FILTER_ALL, FILTER_MAIN]);
});

for (const [name, opts] of [
    ["CLI, no hint headers", {}],
    ["CLI, hint headers", { hints: true }],
    ["Desktop, no hint headers", { entrypoint: "claude-desktop-3p" }],
    ["Desktop, hint headers", { entrypoint: "claude-desktop-3p", hints: true }],
]) {
    test(`two parallel Explore subagents, ${name}: entries, labels and tooltips`, () => {
        const run = twoSubagentRun(opts);
        const entries = buildAgentEntries(run.all);
        assert.deepEqual(labels(entries), ["All", "Main thread", "#1 Explore: List folder files", "#2 Explore: Check installed .NET SDKs"]);
        assert.deepEqual(values(entries), [FILTER_ALL, FILTER_MAIN, filterValueForAgent(AGENT_A), filterValueForAgent(AGENT_B)]);
        assert.equal(entries[2].title, AGENT_A);
        assert.equal(entries[3].title, AGENT_B);
    });

    test(`two parallel Explore subagents, ${name}: filtering`, () => {
        const run = twoSubagentRun(opts);
        const pick = (value) => run.all.filter(r => matchesAgentFilter(r, value)).map(r => r.id);
        assert.deepEqual(pick(FILTER_ALL), run.all.map(r => r.id));
        assert.deepEqual(pick(FILTER_MAIN), [run.title, run.spawn, run.running, run.sugg1, run.report].map(r => r.id));
        assert.deepEqual(pick(filterValueForAgent(AGENT_A)), [run.subA1, run.subA2].map(r => r.id));
        assert.deepEqual(pick(filterValueForAgent(AGENT_B)), [run.subB1, run.subB2].map(r => r.id));
        assert.deepEqual(pick(FILTER_UNKNOWN), []);
    });
}

test("label falls back to the agent id while the Agent call is not in the buffer, then updates", () => {
    const spawn = mainSpawnTurn();
    const subA = subagentTurn(AGENT_A);
    const subB = subagentTurn(AGENT_B);
    assert.deepEqual(labels(buildAgentEntries([spawn, subA, subB])), ["All", "Main thread", "#1 Subagent a43044fd", "#2 Subagent a852c6bf"]);
    const running = mainAfterLaunch();
    assert.deepEqual(labels(buildAgentEntries([spawn, subA, subB, running])), ["All", "Main thread", "#1 Explore: List folder files", "#2 Explore: Check installed .NET SDKs"]);
});

test("one subagent labelled, the other still on the fallback", () => {
    const list = [mainSpawnTurn(), subagentTurn(AGENT_A), subagentTurn(AGENT_B), mainAfterLaunch({}, { only: "toolu_B" })];
    assert.deepEqual(labels(buildAgentEntries(list)), ["All", "Main thread", "#1 Subagent a43044fd", "#2 Explore: Check installed .NET SDKs"]);
});

test("numbering follows the first request time, not the array order", () => {
    const subB = subagentTurn(AGENT_B);
    const subA = subagentTurn(AGENT_A);
    // Array order A then B, but B started first.
    assert.deepEqual(labels(buildAgentEntries([subA, subB])), ["All", "Main thread", "#1 Subagent a852c6bf", "#2 Subagent a43044fd"]);
});

test("numbering is stable when later requests arrive", () => {
    const run = twoSubagentRun();
    const early = buildAgentEntries(run.all.slice(0, 5));
    const late = buildAgentEntries(run.all);
    assert.deepEqual(values(early), values(late));
});

test("Subagent (unknown) entry comes last and filters billing-flag requests without agent id", () => {
    const unknown = request({ headers: cliHeaders(), body: { system: systemBlocks("cli", true), messages: [{ role: "user", content: "task" }] } });
    const list = [mainSpawnTurn(), subagentTurn(AGENT_A), unknown];
    const entries = buildAgentEntries(list);
    assert.deepEqual(values(entries), [FILTER_ALL, FILTER_MAIN, filterValueForAgent(AGENT_A), FILTER_UNKNOWN]);
    assert.equal(entries[3].label, "Subagent (unknown)");
    assert.deepEqual(list.filter(r => matchesAgentFilter(r, FILTER_UNKNOWN)), [unknown]);
    assert.equal(matchesAgentFilter(unknown, FILTER_MAIN), false);
});

test("a subagent that appears only in count_tokens is still attributed by header", () => {
    // conversation.js passes only message calls to buildAgentEntries and hides other requests
    // under every filter except All; here the attribution itself is checked.
    const ct = countTokens({ agentId: AGENT_A });
    assert.equal(filterValueOf(ct), filterValueForAgent(AGENT_A));
    assert.equal(filterValueOf(countTokens()), FILTER_MAIN);
});

test("an updated request object (same id, new object) is attributed afresh", () => {
    const first = subagentTurn(AGENT_A);
    const updated = { ...first, statusCode: 200 };
    assert.equal(filterValueOf(first), filterValueOf(updated));
    assert.equal(extractSpawns(updated).length, 0);
});

test("missing or empty filter value matches everything", () => {
    const req = subagentTurn(AGENT_A);
    assert.equal(matchesAgentFilter(req, undefined), true);
    assert.equal(matchesAgentFilter(req, ""), true);
    assert.equal(matchesAgentFilter(req, FILTER_ALL), true);
});

// ---------- Additions for the Agent Timeline (isMessageRequest, sessionIdOf, isSideRequest, extractReturns) ----------

test("isMessageRequest: POST /v1/messages only (query and trailing slash ignored)", () => {
    assert.equal(isMessageRequest(mainSpawnTurn()), true);
    assert.equal(isMessageRequest({ method: "post", path: "/v1/messages/" }), true);
    assert.equal(isMessageRequest(countTokens()), false);
    assert.equal(isMessageRequest({ method: "GET", path: "/v1/models" }), false);
    assert.equal(isMessageRequest({ method: "GET", path: "/v1/messages" }), false);
    assert.equal(isMessageRequest(undefined), false);
});

test("sessionIdOf: header first, then metadata.user_id (JSON string, object, older form), else null", () => {
    assert.equal(sessionIdOf(mainSpawnTurn()), SESSION);
    const fromJson = request({ headers: {}, body: { metadata: { user_id: JSON.stringify({ device_id: "d", session_id: "s-json" }) }, messages: [] } });
    assert.equal(sessionIdOf(fromJson), "s-json");
    const fromObject = request({ headers: {}, body: { metadata: { user_id: { session_id: "s-obj" } }, messages: [] } });
    assert.equal(sessionIdOf(fromObject), "s-obj");
    const legacy = request({ headers: {}, body: { metadata: { user_id: "user_abc_account__session_1234-abcd" }, messages: [] } });
    assert.equal(sessionIdOf(legacy), "1234-abcd");
    assert.equal(sessionIdOf(desktopAppTitle()), null);
    assert.equal(sessionIdOf(request({ headers: {}, body: undefined })), null);
});

test("isSideRequest: suggestion, CLI title and Desktop app title, with and without hint headers", () => {
    for (const req of [suggestion(), suggestion({ hints: true }), cliTitle(), cliTitle({ hints: true }), desktopAppTitle()]) {
        assert.equal(isSideRequest(req), true, req.requestBody.slice(0, 80));
    }
});

test("isSideRequest: conversation turns are not side requests, even when they mention the markers", () => {
    for (const opts of [{}, { hints: true }, { entrypoint: "claude-desktop-3p" }]) {
        const run = twoSubagentRun(opts);
        for (const req of [run.spawn, run.subA1, run.subB2, run.running, run.report]) assert.equal(isSideRequest(req), false);
    }
    const mentions = request({
        headers: cliHeaders(),
        body: { messages: [
            { role: "user", content: "What does [SUGGESTION MODE: mean in CAE?" },
            { role: "assistant", content: "It marks a json_schema title request." },
            { role: "user", content: "Thanks" },
        ] },
    });
    assert.equal(isSideRequest(mentions), false);
});

function handBackText(agentId, escaped = false) {
    const lt = escaped ? "<\\~" : "<";
    return `Another Claude session sent a message:\n${lt}agent-message from="${agentId}">\n[Subagent hand-back]\n  Report.\n${lt}/agent-message>\nThat "other Claude session" is an agent working inside this same session.`;
}

function notificationText(agentId) {
    return `[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>`;
}

test("extractReturns finds the hand-back and the task-notification (also the <\\~ form)", () => {
    const req = request({
        headers: cliHeaders(),
        body: { messages: [
            { role: "user", content: [{ type: "text", text: "hello" }, { type: "text", text: handBackText(AGENT_A) }] },
            { role: "system", content: [{ type: "text", text: notificationText(AGENT_B) }] },
            { role: "user", content: handBackText(AGENT_B, true) },
        ] },
    });
    assert.deepEqual(extractReturns(req), [AGENT_A, AGENT_B]);
    const inToolResult = request({ headers: cliHeaders(), body: { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: notificationText(AGENT_A) }] }] }] } });
    assert.deepEqual(extractReturns(inToolResult), [AGENT_A]);
});

test("extractReturns: nothing in a plain turn, a missing body or broken JSON", () => {
    assert.deepEqual(extractReturns(mainAfterLaunch()), []);
    assert.deepEqual(extractReturns(request({ headers: cliHeaders(), body: undefined })), []);
    assert.deepEqual(extractReturns({ requestBody: "{agent-message from=\"x\"" }), []);
});

// ---------- Characterisation tests (pin the behaviour before the SonarQube refactoring) ----------

test("isMessageRequest: paths, methods and odd inputs", () => {
    const post = (path) => isMessageRequest({ method: "POST", path });
    assert.equal(post("/v1/messages"), true);
    assert.equal(post("/v1/messages/"), true);
    assert.equal(post("/v1/messages?beta=true"), true);
    assert.equal(post("/v1/messages/?beta=true"), true);
    assert.equal(post("/v1/messages///"), true);
    assert.equal(post("/v1/messages//?x=1"), true);
    assert.equal(post("/proxy/v1/messages"), true);
    assert.equal(isMessageRequest({ method: "post", path: "/v1/messages" }), true);
    assert.equal(isMessageRequest({ method: "GET", path: "/v1/messages" }), false);
    assert.equal(post("/v1/messages/count_tokens"), false);
    assert.equal(post("/v1/messages/count_tokens/"), false);
    assert.equal(post("/v1/messagesx"), false);
    assert.equal(post("v1/messages"), false);
    assert.equal(post(""), false);
    assert.equal(post("/"), false);
    assert.equal(post("///"), false);
    assert.equal(post(undefined), false);
    assert.equal(isMessageRequest({ path: "/v1/messages" }), false);
    assert.equal(isMessageRequest(null), false);
    assert.equal(isMessageRequest(undefined), false);
});

test("hasSubagentBillingFlag: system as array (also empty), string, and anything else", () => {
    const flag = (system) => hasSubagentBillingFlag({ requestBody: JSON.stringify({ system, note: "cc_is_subagent=true" }) });
    assert.equal(flag([{ type: "text", text: billing("cli", true) }]), true);
    assert.equal(flag([billing("cli", true)]), true);
    assert.equal(flag([]), false);
    assert.equal(flag([null]), false);
    assert.equal(flag(billing("cli", true)), true);
    assert.equal(flag("cc_is_subagent=true"), true);
    assert.equal(flag("xcc_is_subagent=true"), false);
    assert.equal(flag(undefined), false);
    assert.equal(flag(null), false);
    assert.equal(flag({ text: billing("cli", true) }), false);
    assert.equal(flag(42), false);
});

test("extractSpawns: Task tool, input fallbacks, trimming, odd blocks, order of results", () => {
    const body = {
        messages: [
            null,
            { role: "user", content: "string content is skipped" },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "agentId: a333 early result" }] },
            { role: "assistant", content: [
                null,
                "a string block",
                { type: "tool_use", name: "Agent", input: { description: "no id" } },
                { type: "tool_use", id: "t1", name: "Task", input: { description: "  Spaced  ", subagent_type: " Plan " } },
                { type: "tool_use", id: "t2", name: "Agent" },
                { type: "tool_use", id: "t3", name: "Agent", input: { description: 7, subagent_type: ["x"] } },
            ] },
            { role: "user", content: [
                { type: "tool_result", content: "agentId: a999 no tool_use_id" },
                { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "line one" }, "agentId: a222"] },
                { type: "tool_result", tool_use_id: "t1", content: { text: "agentId: a111" } },
                { type: "tool_result", tool_use_id: "t1", content: "agentId: a111b again" },
            ] },
        ],
    };
    assert.deepEqual(extractSpawns(request({ headers: cliHeaders(), body })), [
        { agentId: "a333", toolUseId: "t3", subagentType: "", description: "" },
        { agentId: "a222", toolUseId: "t2", subagentType: "", description: "" },
        { agentId: "a111", toolUseId: "t1", subagentType: "Plan", description: "Spaced" },
        { agentId: "a111b", toolUseId: "t1", subagentType: "Plan", description: "Spaced" },
    ]);
    assert.deepEqual(extractSpawns({ requestBody: JSON.stringify({ messages: "agentId: x" }) }), []);
    assert.deepEqual(extractSpawns({ requestBody: JSON.stringify({ note: "agentId: x" }) }), []);
    assert.deepEqual(extractSpawns(null), []);
    const req = mainAfterLaunch();
    assert.equal(extractSpawns(req), extractSpawns(req), "cached per object");
});

test("isSideRequest: headers, body shapes and where the suggestion marker sits", () => {
    const withBody = (body, headers = {}) => ({ requestHeaders: headers, requestBody: body === undefined ? undefined : JSON.stringify(body) });
    const title = { output_config: { format: { type: "json_schema", schema: { properties: { title: {} } } } } };
    assert.equal(isSideRequest({ requestHeaders: { "user-agent": "x Electron/45.0 y" } }), true);
    assert.equal(isSideRequest({ requestHeaders: { "User-Agent": "NotElectron/45.0" } }), false);
    assert.equal(isSideRequest({ requestHeaders: { "X-Claude-Code-Request-Class": "  Auxiliary " } }), true);
    assert.equal(isSideRequest({ requestHeaders: { "x-claude-code-request-class": "main" } }), false);
    assert.equal(isSideRequest(null), false);
    assert.equal(isSideRequest({}), false);
    assert.equal(isSideRequest({ requestBody: 5 }), false);
    assert.equal(isSideRequest({ requestBody: "{broken json_schema [SUGGESTION MODE:" }), false);
    assert.equal(isSideRequest(withBody(title)), true);
    assert.equal(isSideRequest(withBody({ output_config: { format: { type: "json_schema", schema: { properties: { name: {} } } } } })), false);
    assert.equal(isSideRequest(withBody({ output_config: { format: { type: "text", schema: { properties: { title: {} } } } }, note: "json_schema" })), false);
    assert.equal(isSideRequest(withBody({ output_config: { format: { type: "json_schema" } } })), false);
    assert.equal(isSideRequest(withBody({ ...title, messages: [{ role: "user", content: "plain" }] })), true);
    assert.equal(isSideRequest(withBody({ messages: [{ role: "user", content: "   [SUGGESTION MODE: x]" }] })), true);
    assert.equal(isSideRequest(withBody({ messages: [{ role: "user", content: [{ type: "tool_result", content: "[SUGGESTION MODE: x]" }] }] })), true);
    assert.equal(isSideRequest(withBody({ messages: [{ role: "user", content: [{ type: "text", text: "[SUGGESTION MODE: x]" }, null] }, null] })), true);
    assert.equal(isSideRequest(withBody({ messages: [{ role: "user", content: "[SUGGESTION MODE: x]" }, { role: "user", content: "later" }] })), false);
    assert.equal(isSideRequest(withBody({ messages: [{ role: "user", content: "[SUGGESTION MODE: x]" }, { role: "assistant", content: "ok" }] })), true);
    assert.equal(isSideRequest(withBody({ messages: [{ role: "assistant", content: "[SUGGESTION MODE: x]" }] })), false);
    assert.equal(isSideRequest(withBody({ messages: "[SUGGESTION MODE: x]" })), false);
    assert.equal(isSideRequest(withBody({ note: "[SUGGESTION MODE: x] json_schema" })), false);
});

test("extractReturns: duplicates removed in order found, odd messages, cache and other inputs", () => {
    const req = request({
        headers: cliHeaders(),
        body: { system: "agent-message", messages: [
            null,
            { role: "user", content: notificationText(AGENT_B) },
            { role: "user", content: [{ type: "text", text: handBackText(AGENT_A) }, { type: "text", text: handBackText(AGENT_B) }] },
            { role: "user", content: `${notificationText(AGENT_A)}\n${handBackText("a3")}` },
            { role: "user" },
        ] },
    });
    assert.deepEqual(extractReturns(req), [AGENT_B, AGENT_A, "a3"]);
    assert.equal(extractReturns(req), extractReturns(req), "cached per object");
    assert.deepEqual(extractReturns({ requestBody: JSON.stringify({ system: handBackText(AGENT_A), messages: [] }) }), []);
    assert.deepEqual(extractReturns({ requestBody: JSON.stringify({ messages: handBackText(AGENT_A) }) }), []);
    assert.deepEqual(extractReturns({ requestBody: 7 }), []);
    assert.deepEqual(extractReturns(null), []);
    assert.deepEqual(extractReturns("agent-message"), []);
    assert.notEqual(extractReturns(null), extractReturns(null), "not cached for a non-object");
});

test("isSideRequest: title schema check with odd format values (pinned before the optional-chain change)", () => {
    const withFormat = (format) => ({ requestBody: JSON.stringify({ output_config: { format }, note: "json_schema" }) });
    for (const format of [0, "", false, null, "json_schema", {}, { type: "JSON_SCHEMA", schema: { properties: { title: {} } } }]) {
        assert.equal(isSideRequest(withFormat(format)), false, JSON.stringify(format));
    }
    assert.equal(isSideRequest(withFormat({ type: "json_schema", schema: { properties: { title: {} } } })), true);
    assert.equal(isSideRequest({ requestBody: JSON.stringify({ output_config: 0, note: "json_schema" }) }), false);
});

test("no text written by agents.js contains an em dash", () => {
    // Guard for the writing rule; the labels and tooltips are user-visible.
    const entries = buildAgentEntries(twoSubagentRun().all.concat([request({ headers: cliHeaders(), body: { system: systemBlocks("cli", true), messages: [] } })]));
    for (const e of entries) {
        assert.equal(e.label.includes("\u2014"), false);
        assert.equal(e.title.includes("\u2014"), false);
    }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
