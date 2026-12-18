// Tests for the Agent Timeline's data model (CodingAgentExplorer/wwwroot/js/timeline-model.js).
// Hand-made requests shaped like the 2026-12-17 captures (CLI and Claude Desktop, with and without
// CLAUDE_CODE_GATEWAY_HINT_HEADERS). No app, no network, no API key.
//
//   node scripts/test-timeline.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import { buildAgentEntries } from "../CodingAgentExplorer/wwwroot/js/agents.js";
import {
    OWNER_MAIN, OWNER_UNKNOWN, PROMPT_LONG_LENGTH, PROMPT_SHORT_LENGTH, agentShortName, buildTimeline,
    isTimelineRequest, joinChipText, joinTooltip, promptOf, responseContains, spawnTooltip,
    stripHarness, truncateAtWord,
} from "../CodingAgentExplorer/wwwroot/js/timeline-model.js";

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

const A = "a43044fde4b2bc293";
const B = "a852c6bfa4c4e8340";
const C = "a99c0ffee0000c0de";
const NESTED = "a5e5e5e5e5e5e5e5e";
const SESSION_1 = "11111111-2222-3333-4444-555555555555";
const SESSION_2 = "66666666-7777-8888-9999-000000000000";

let nextId = 1;
let clock = Date.parse("2026-12-17T10:40:14Z");

function headers({ session = SESSION_1, agentId = null, hints = false, cls = null, desktop = false } = {}) {
    const h = {
        "User-Agent": desktop ? "claude-cli/2.1.347 (external, claude-desktop-3p, agent-sdk/0.3.347)" : "claude-cli/2.1.351 (external, cli)",
        "x-app": "cli",
        "x-api-key": "[REDACTED]",
    };
    if (session) h["X-Claude-Code-Session-Id"] = session;
    if (agentId) h["x-claude-code-agent-id"] = agentId;
    if (hints) h["x-claude-code-request-class"] = cls || (agentId ? "subagent" : "main");
    return h;
}

function system(subagent) {
    return [
        { type: "text", text: `x-anthropic-billing-header: cc_version=2.1.351.11a; cc_entrypoint=cli;${subagent ? " cc_is_subagent=true;" : ""}` },
        { type: "text", text: "You are Claude Code." },
    ];
}

// SSE events of a response with text and the given tool_use ids (as content_block_start events).
function sse(toolUseIds = []) {
    const events = [{ eventType: "message_start", data: JSON.stringify({ type: "message_start" }) }];
    toolUseIds.forEach((id, i) => {
        events.push({ eventType: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: i, content_block: { type: "tool_use", id, name: "Agent", input: {} } }) });
    });
    events.push({ eventType: "message_stop", data: JSON.stringify({ type: "message_stop" }) });
    return events;
}

function req({ owner = OWNER_MAIN, opts = {}, messages = [{ role: "user", content: "hi" }], toolUses = [], path = "/v1/messages?beta=true", body = undefined, statusCode = 200, extra = {} }) {
    clock += 1000;
    const subagent = owner !== OWNER_MAIN;
    const agentId = subagent && owner !== OWNER_UNKNOWN ? owner : null;
    return {
        id: `r${nextId++}`,
        timestamp: new Date(clock).toISOString(),
        method: "POST",
        path,
        model: "claude-sonnet-5-5",
        statusCode,
        inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 100, cacheReadInputTokens: 1000,
        isStreaming: true,
        sseEvents: sse(toolUses),
        requestHeaders: headers({ ...opts, agentId }),
        requestBody: JSON.stringify(body ?? { model: "claude-sonnet-5-5", system: system(subagent), messages }),
        ...extra,
    };
}

const SPAWN_INPUT = {
    [A]: { id: "toolu_A", description: "List folder files", subagent_type: "Explore" },
    [B]: { id: "toolu_B", description: "Check installed .NET SDKs", subagent_type: "Explore" },
    [C]: { id: "toolu_C", description: "Count README lines", subagent_type: "Explore" },
    [NESTED]: { id: "toolu_N", description: "Nested helper", subagent_type: "general-purpose" },
};

// The main agent's history after spawning the given agents: Agent tool_use blocks and their results.
function launched(ids) {
    return [
        { role: "user", content: "Start subagents." },
        { role: "assistant", content: ids.map(id => ({ type: "tool_use", id: SPAWN_INPUT[id].id, name: "Agent", input: { description: SPAWN_INPUT[id].description, subagent_type: SPAWN_INPUT[id].subagent_type, prompt: "Go." } })) },
        { role: "user", content: ids.map(id => ({ type: "tool_result", tool_use_id: SPAWN_INPUT[id].id, content: [{ type: "text", text: `Async agent launched successfully.\nagentId: ${id} (internal ID, do not mention to the user)` }] })) },
    ];
}

function handBack(id) {
    return { role: "user", content: [{ type: "text", text: `Another Claude session sent a message:\n<agent-message from="${id}">\n[Subagent hand-back]\n  Report.\n</agent-message>` }] };
}

function notification(id) {
    return { role: "system", content: [{ type: "text", text: `[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` }] };
}

function suggestion(opts = {}) {
    return req({ opts: { ...opts, cls: opts.hints ? "auxiliary" : null }, messages: [{ role: "user", content: "[SUGGESTION MODE: Suggest what the user might naturally type next into Claude Code.]" }] });
}

function cliTitle(opts = {}) {
    return req({
        opts: { ...opts, cls: opts.hints ? "auxiliary" : null },
        body: { model: "claude-haiku-5-5", system: system(false), messages: [{ role: "user", content: "<session>x</session>" }], output_config: { format: { type: "json_schema", schema: { type: "object", properties: { title: { type: "string" } } } } } },
    });
}

function desktopAppTitle() {
    const r = req({ body: { model: "claude-haiku-5-5", system: "You write short session titles.", messages: [{ role: "user", content: "Write a <title>" }] } });
    r.requestHeaders = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Claude/19.28495.1 Chrome/156.0.8078.129 Electron/45.7.0 Safari/537.36" };
    return r;
}

function countTokens(opts = {}) {
    return req({ opts, path: "/v1/messages/count_tokens?beta=true" });
}

// Three Explore subagents in parallel, as in the live test prompt. Arrival order of a real run.
function threeParallel(opts = {}) {
    const r = {};
    r.title = opts.desktop ? desktopAppTitle() : cliTitle(opts);
    r.ct = countTokens(opts);
    r.spawn = req({ opts, toolUses: ["toolu_A", "toolu_B", "toolu_C"] });
    r.a1 = req({ owner: A, opts });
    r.b1 = req({ owner: B, opts });
    r.c1 = req({ owner: C, opts });
    r.running = req({ opts, messages: launched([A, B, C]) });
    r.sugg = suggestion(opts);
    r.a2 = req({ owner: A, opts });
    r.b2 = req({ owner: B, opts });
    r.c2 = req({ owner: C, opts });
    r.b3 = req({ owner: B, opts });
    r.retA = req({ opts, messages: [...launched([A, B, C]), handBack(A)] });
    r.retC = req({ opts, messages: [...launched([A, B, C]), handBack(A), notification(C)] });
    r.retB = req({ opts, messages: [...launched([A, B, C]), handBack(A), notification(C), handBack(B)] });
    r.all = [r.title, r.ct, r.spawn, r.a1, r.b1, r.c1, r.running, r.sugg, r.a2, r.b2, r.c2, r.b3, r.retA, r.retC, r.retB];
    return r;
}

const rowIds = (t) => t.rows.map(row => row.id);
const rowOf = (t, r) => t.rows.findIndex(row => row.id === r.id);
const agent = (t, id) => t.agents.find(a => a.agentId === id);

// ---------- Tests ----------

console.log("timeline-model.js");

test("empty buffer gives no rows, agents or dividers, one column", () => {
    assert.deepEqual(buildTimeline([]), { rows: [], agents: [], dividers: [], columns: 1 });
    assert.deepEqual(buildTimeline(undefined), { rows: [], agents: [], dividers: [], columns: 1 });
});

test("isTimelineRequest leaves out count_tokens, side requests and requests without a session id", () => {
    assert.equal(isTimelineRequest(countTokens()), false);
    assert.equal(isTimelineRequest(suggestion()), false);
    assert.equal(isTimelineRequest(suggestion({ hints: true })), false);
    assert.equal(isTimelineRequest(cliTitle()), false);
    assert.equal(isTimelineRequest(desktopAppTitle()), false);
    assert.equal(isTimelineRequest(req({ opts: { session: null } })), false);
    assert.equal(isTimelineRequest({ method: "GET", path: "/v1/models", requestHeaders: headers() }), false);
    assert.equal(isTimelineRequest(req({})), true);
    assert.equal(isTimelineRequest(req({ owner: A })), true);
});

test("responseContains looks in SSE event data and in a plain response body", () => {
    assert.equal(responseContains(req({ toolUses: ["toolu_X"] }), "toolu_X"), true);
    assert.equal(responseContains({ responseBody: '{"content":[{"type":"tool_use","id":"toolu_Y"}]}' }, "toolu_Y"), true);
    assert.equal(responseContains(req({}), "toolu_X"), false);
    assert.equal(responseContains(req({ toolUses: ["toolu_X"] }), ""), false);
});

for (const [name, opts] of [
    ["CLI, no hint headers", {}],
    ["CLI, hint headers", { hints: true }],
    ["Desktop, no hint headers", { desktop: true }],
    ["Desktop, hint headers", { desktop: true, hints: true }],
]) {
    test(`three parallel subagents, ${name}: rows, owners and labels`, () => {
        const r = threeParallel(opts);
        const t = buildTimeline(r.all);
        assert.deepEqual(rowIds(t), [r.spawn, r.a1, r.b1, r.c1, r.running, r.a2, r.b2, r.c2, r.b3, r.retA, r.retC, r.retB].map(x => x.id));
        assert.deepEqual(t.agents.map(a => a.label), ["#1 Explore: List folder files", "#2 Explore: Check installed .NET SDKs", "#3 Explore: Count README lines"]);
        assert.deepEqual(t.rows.map(row => row.owner), [OWNER_MAIN, A, B, C, OWNER_MAIN, A, B, C, B, OWNER_MAIN, OWNER_MAIN, OWNER_MAIN]);
    });

    test(`three parallel subagents, ${name}: spawn, return, counts and columns`, () => {
        const r = threeParallel(opts);
        const t = buildTimeline(r.all);
        const spawnRow = rowOf(t, r.spawn);
        for (const id of [A, B, C]) {
            assert.equal(agent(t, id).spawnRowIndex, spawnRow, id);
            assert.equal(agent(t, id).parentId, OWNER_MAIN, id);
        }
        assert.equal(agent(t, A).returnRowIndex, rowOf(t, r.retA));
        assert.equal(agent(t, C).returnRowIndex, rowOf(t, r.retC)); // task-notification
        assert.equal(agent(t, B).returnRowIndex, rowOf(t, r.retB));
        assert.deepEqual(t.agents.map(a => a.requestCount), [2, 3, 2]);
        assert.deepEqual(t.agents.map(a => a.column), [1, 2, 3]);
        assert.equal(t.columns, 4);
        assert.deepEqual(t.rows.map(row => row.column), [0, 1, 2, 3, 0, 1, 2, 3, 2, 0, 0, 0]);
        assert.equal(t.dividers.length, 1);
        assert.equal(t.dividers[0].rowIndex, 0);
    });
}

test("labels and numbers match the Conversation View dropdown", () => {
    const r = threeParallel();
    const dropdown = buildAgentEntries(r.all.filter(x => x.path.startsWith("/v1/messages?") || x.path === "/v1/messages"))
        .filter(e => e.value.startsWith("agent:"));
    const t = buildTimeline(r.all);
    assert.deepEqual(t.agents.map(a => a.label), dropdown.map(e => e.label));
    assert.deepEqual(t.agents.map(a => a.filterValue), dropdown.map(e => e.value));
    assert.deepEqual(t.agents.map(a => a.n), [1, 2, 3]);
});

test("the join counts only the subagent's own requests (count_tokens left out)", () => {
    const r = threeParallel();
    const extra = countTokens({});
    extra.requestHeaders["x-claude-code-agent-id"] = A;
    const t = buildTimeline([...r.all, extra]);
    assert.equal(agent(t, A).requestCount, 2);
});

test("no report yet: open branch to the last row", () => {
    const r = threeParallel();
    const t = buildTimeline(r.all.filter(x => x !== r.retB));
    const b = agent(t, B);
    assert.equal(b.returnRowIndex, null);
    assert.equal(b.endRowIndex, t.rows.length - 1);
});

test("spawn fallback: no response captured, branch starts at the parent's last row before the tool_result", () => {
    const r = threeParallel();
    r.spawn.sseEvents = [];
    const t = buildTimeline(r.all);
    assert.equal(agent(t, A).spawnRowIndex, rowOf(t, r.spawn));
});

test("spawn not in the buffer: parent main, branch starts at the first request, fallback label", () => {
    const a1 = req({ owner: A });
    const a2 = req({ owner: A });
    const t = buildTimeline([a1, a2]);
    const a = agent(t, A);
    assert.equal(a.parentId, OWNER_MAIN);
    assert.equal(a.spawnRowIndex, null);
    assert.equal(a.startRowIndex, 0);
    assert.equal(a.label, "#1 Subagent a43044fd");
});

test("return found only in the parent's rows after the subagent's last request", () => {
    const spawn = req({ toolUses: ["toolu_A"] });
    const a1 = req({ owner: A });
    const running = req({ messages: launched([A]) });
    const a2 = req({ owner: A, messages: [handBack(A)] }); // a hand-back text in the subagent's own body
    const ret = req({ messages: [...launched([A]), handBack(A)] });
    const t = buildTimeline([spawn, a1, running, a2, ret]);
    assert.equal(agent(t, A).returnRowIndex, rowOf(t, ret));
});

test("columns are reused after a branch has returned", () => {
    const spawnA = req({ toolUses: ["toolu_A"] });
    const a1 = req({ owner: A });
    const runA = req({ messages: launched([A]) });
    const retA = req({ messages: [...launched([A]), handBack(A)] });
    const spawnB = req({ messages: [...launched([A]), handBack(A)], toolUses: ["toolu_B"] });
    const b1 = req({ owner: B });
    const runB = req({ messages: [...launched([A]), handBack(A), ...launched([B])] });
    const retB = req({ messages: [...launched([A]), handBack(A), ...launched([B]), handBack(B)] });
    const t = buildTimeline([spawnA, a1, runA, retA, spawnB, b1, runB, retB]);
    assert.deepEqual(t.agents.map(a => a.column), [1, 1]);
    assert.equal(t.columns, 2);
});

test("sessions are merged onto one spine with one divider per session (also when they overlap)", () => {
    const s1a = req({});
    const s2a = req({ opts: { session: SESSION_2 } });
    const s1b = req({});
    const s2b = req({ opts: { session: SESSION_2 } });
    const t = buildTimeline([s1a, s2a, s1b, s2b]);
    assert.deepEqual(t.rows.map(row => row.column), [0, 0, 0, 0]);
    assert.deepEqual(t.dividers.map(d => [d.rowIndex, d.sessionId]), [[0, SESSION_1], [1, SESSION_2]]);
    assert.equal(t.dividers[1].timestamp, s2a.timestamp);
});

test("Subagent (unknown): one column from first to last request, no spawn or join", () => {
    const main1 = req({});
    const u1 = req({ owner: OWNER_UNKNOWN });
    const u2 = req({ owner: OWNER_UNKNOWN });
    const main2 = req({});
    const t = buildTimeline([main1, u1, u2, main2]);
    assert.equal(t.agents.length, 1);
    const u = t.agents[0];
    assert.equal(u.key, OWNER_UNKNOWN);
    assert.equal(u.agentId, null);
    assert.equal(u.label, "Subagent (unknown)");
    assert.equal(u.filterValue, "unknown-subagent");
    assert.equal(u.spawnRowIndex, null);
    assert.equal(u.returnRowIndex, null);
    assert.deepEqual([u.startRowIndex, u.endRowIndex], [1, 2]);
    assert.equal(u.requestCount, 2);
});

test("nested subagent: parent is the subagent that spawned it, drawn from its column (prepared, not live-tested)", () => {
    const spawn = req({ toolUses: ["toolu_A"] });
    const a1 = req({ owner: A, toolUses: ["toolu_N"] });
    const running = req({ messages: launched([A]) });
    const n1 = req({ owner: NESTED });
    const a2 = req({ owner: A, messages: launched([NESTED]) });
    const n2 = req({ owner: NESTED });
    const a3 = req({ owner: A, messages: [...launched([NESTED]), handBack(NESTED)] });
    const ret = req({ messages: [...launched([A]), handBack(A)] });
    const t = buildTimeline([spawn, a1, running, n1, a2, n2, a3, ret]);
    const a = agent(t, A);
    const n = agent(t, NESTED);
    assert.equal(n.parentId, A);
    assert.equal(n.spawnRowIndex, rowOf(t, a1));
    assert.equal(n.returnRowIndex, rowOf(t, a3));
    assert.equal(a.returnRowIndex, rowOf(t, ret));
    assert.notEqual(n.column, a.column);
    assert.equal(n.column, 2);
});

test("rows carry time, model, tokens, status and error flag", () => {
    const ok = req({});
    const bad = req({ statusCode: 529 });
    const broken = req({ statusCode: null, extra: { error: "upstream failed" } });
    const t = buildTimeline([ok, bad, broken]);
    assert.deepEqual(t.rows[0].tokens, { input: 10, output: 20, cacheWrite: 100, cacheRead: 1000 });
    assert.equal(t.rows[0].model, "claude-sonnet-5-5");
    assert.equal(t.rows[0].timestamp, ok.timestamp);
    assert.deepEqual(t.rows.map(row => row.isError), [false, true, true]);
    assert.equal(t.rows[2].status, null);
});

test("rows follow the timestamp, then the buffer order", () => {
    const first = req({});
    const second = req({});
    const same = { ...req({}), timestamp: second.timestamp };
    const t = buildTimeline([second, same, first]);
    assert.deepEqual(rowIds(t), [first.id, second.id, same.id]);
});

test("an updated request object (same id) gives the same picture", () => {
    const r = threeParallel();
    const before = buildTimeline(r.all);
    const updated = r.all.map(x => ({ ...x }));
    const after = buildTimeline(updated);
    assert.deepEqual(after, before);
});

test("no label written by the model contains an em dash", () => {
    const t = buildTimeline(threeParallel().all.concat([req({ owner: OWNER_UNKNOWN })]));
    for (const a of t.agents) assert.equal(a.label.includes("\u2014"), false);
});

// ---------- Prompt snippets ----------

const reminder = (text) => ({ type: "text", text: `<system-reminder id="x1">\n${text}\n</system-reminder>` });
const userText = (text) => ({ type: "text", text });
const toolUse = (id, name) => ({ type: "tool_use", id, name, input: {} });
const toolResult = (id) => ({ type: "tool_result", tool_use_id: id, content: "ok" });
const bodyOf = (messages) => ({ requestBody: JSON.stringify({ messages }) });

test("promptOf: a string prompt, and the prompt after system-reminder blocks", () => {
    assert.deepEqual(promptOf(bodyOf([{ role: "user", content: "List the files" }])), { text: "List the files", toolNames: [] });
    const p = promptOf(bodyOf([{ role: "user", content: [reminder("CLAUDE.md context"), userText("  Count the\n lines  "), reminder("Use SubagentHandback")] }]));
    assert.deepEqual(p, { text: "Count the lines", toolNames: [] });
});

test("promptOf: the last user message counts, also with a role system entry after it", () => {
    const p = promptOf(bodyOf([
        { role: "user", content: "first prompt" },
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
        { role: "user", content: [userText("second prompt")] },
        { role: "system", content: [{ type: "text", text: "Environment note" }] },
    ]));
    assert.equal(p.text, "second prompt");
});

test("promptOf: tool results only gives the tool names from the assistant message before, without duplicates", () => {
    const p = promptOf(bodyOf([
        { role: "user", content: "Do it" },
        { role: "assistant", content: [toolUse("t1", "Bash"), toolUse("t2", "Read"), toolUse("t3", "Bash"), toolUse("t4", "Grep")] },
        { role: "user", content: [toolResult("t1"), toolResult("t2"), toolResult("t3"), toolResult("tx"), reminder("tools reminder")] },
    ]));
    assert.deepEqual(p, { text: null, toolNames: ["Bash", "Read"] });
});

test("promptOf: text typed next to tool results is the prompt; tool names are kept as well", () => {
    const p = promptOf(bodyOf([
        { role: "assistant", content: [toolUse("t1", "Bash")] },
        { role: "user", content: [toolResult("t1"), userText("also check the tests")] },
    ]));
    assert.deepEqual(p, { text: "also check the tests", toolNames: ["Bash"] });
});

test("promptOf: a subagent's report, a task-notification and an interrupt are harness text", () => {
    assert.equal(promptOf(bodyOf([handBack(A)])).text, null);
    assert.equal(promptOf(bodyOf([{ role: "user", content: [reminder("<tools-used-before-summary>PowerShell</tools-used-before-summary>"), userText(`Another Claude session sent a message:\n<\\~agent-message from="${A}">\n  Report.\n<\\~/agent-message>\nThat "other Claude session" is an agent.`)] }])).text, null);
    assert.equal(promptOf(bodyOf([{ role: "user", content: [userText("<task-notification>\n<task-id>x</task-id>\n</task-notification>")] }])).text, null);
    assert.equal(promptOf(bodyOf([{ role: "user", content: [userText("[Request interrupted by user for tool use]")] }])).text, null);
    assert.equal(promptOf(bodyOf([{ role: "user", content: [userText("[Request interrupted by user]")] }])).text, null);
});

test("stripHarness: reminders inline and unclosed, local command output, slash command wrappers", () => {
    assert.equal(stripHarness('Fix the bug <system-reminder>\nnote\n</system-reminder> in Program.cs'), "Fix the bug in Program.cs");
    assert.equal(stripHarness("Fix it <system-reminder>never closed"), "Fix it");
    assert.equal(stripHarness("<local-command-caveat>Caveat: generated by local commands</local-command-caveat>"), "");
    assert.equal(stripHarness("<local-command-stdout>Total cost: $0.01</local-command-stdout>"), "");
    assert.equal(stripHarness("<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>PR 12</command-args>"), "/review PR 12");
    assert.equal(stripHarness("<bash-input>dotnet --version</bash-input>"), "dotnet --version");
    assert.equal(stripHarness("<bash-stdout>10.0.100</bash-stdout><bash-stderr></bash-stderr>"), "");
    assert.equal(stripHarness("A <b>bold</b> tag stays"), "A <b>bold</b> tag stays");
    assert.equal(stripHarness(undefined), "");
});

test("promptOf: no body, a body that is not JSON, no user message", () => {
    const none = { text: null, toolNames: [] };
    assert.deepEqual(promptOf({}), none);
    assert.deepEqual(promptOf({ requestBody: "not json" }), none);
    assert.deepEqual(promptOf(bodyOf([{ role: "assistant", content: "hi" }])), none);
    assert.deepEqual(promptOf(null), none);
});

test("truncateAtWord: cut at a word boundary with an ellipsis, short text unchanged", () => {
    assert.equal(truncateAtWord("short", 60), "short");
    assert.equal(truncateAtWord("x".repeat(60), 60), "x".repeat(60));
    const long = "Start three Explore subagents in parallel: one lists the files in this folder";
    const short = truncateAtWord(long, PROMPT_SHORT_LENGTH);
    assert.equal(short, "Start three Explore subagents in parallel: one lists the\u2026");
    assert.ok(short.length <= PROMPT_SHORT_LENGTH + 1);
    assert.equal(truncateAtWord("y".repeat(70), 60), `${"y".repeat(60)}\u2026`);
    assert.equal(truncateAtWord("z ".repeat(200), PROMPT_LONG_LENGTH).length <= PROMPT_LONG_LENGTH + 1, true);
    assert.equal(truncateAtWord(null, 60), null);
});

test("rows: the prompt where it changes per agent, tool names otherwise, nothing at a report", () => {
    const prompt = "Start two Explore subagents in parallel and then summarise both of their answers for me";
    const first = [{ role: "user", content: [reminder("context"), userText(prompt)] }];
    const spawnMsgs = [...first, { role: "assistant", content: [toolUse("toolu_A", "Agent")] }];
    const spawn = req({ messages: first, toolUses: ["toolu_A"] });
    const task = [{ role: "user", content: [reminder("What the user said"), userText("List the files in this folder."), reminder("Report through SubagentHandback")] }];
    const a1 = req({ owner: A, messages: task });
    const a2 = req({ owner: A, messages: [...task, { role: "assistant", content: [toolUse("t1", "Bash"), toolUse("t2", "Bash")] }, { role: "user", content: [toolResult("t1"), toolResult("t2")] }] });
    const a3 = req({ owner: A, messages: task }); // a retry with the same text
    const running = req({ messages: [...spawnMsgs, { role: "user", content: [toolResult("toolu_A")] }] });
    const ret = req({ messages: [...spawnMsgs, { role: "user", content: [toolResult("toolu_A")] }, { role: "assistant", content: [userText("Running.")] }, handBack(A)] });
    const next = req({ messages: [{ role: "user", content: "Now count the lines" }] });
    const t = buildTimeline([spawn, a1, a2, a3, running, ret, next]);
    const at = (r) => t.rows[rowOf(t, r)];

    assert.equal(at(spawn).promptShort, "Start two Explore subagents in parallel and then summarise\u2026");
    assert.equal(at(spawn).promptLong, prompt);
    assert.equal(at(a1).promptShort, "List the files in this folder.");
    assert.deepEqual([at(a2).promptShort, at(a2).toolNames], [null, ["Bash"]]);
    assert.deepEqual([at(a3).promptShort, at(a3).promptLong, at(a3).toolNames], [null, null, []]);
    assert.deepEqual([at(running).promptShort, at(running).toolNames], [null, ["Agent"]]);
    assert.deepEqual([at(ret).promptShort, at(ret).toolNames], [null, []]);
    assert.equal(at(next).promptShort, "Now count the lines");
    assert.equal(PROMPT_SHORT_LENGTH, 60);
    assert.equal(PROMPT_LONG_LENGTH, 300);
});

test("rows: the same text in two agents is shown in each", () => {
    const m1 = req({ messages: [{ role: "user", content: "Go." }] });
    const a1 = req({ owner: A, messages: [{ role: "user", content: "Go." }] });
    const t = buildTimeline([m1, a1]);
    assert.deepEqual(t.rows.map(r => r.promptShort), ["Go.", "Go."]);
});

// ---------- Chip text and tooltips ----------

test("joinChipText: singular and plural", () => {
    assert.equal(joinChipText({ n: 1, requestCount: 2 }), "#1 reported back (2 requests)");
    assert.equal(joinChipText({ n: 4, requestCount: 1 }), "#4 reported back (1 request)");
    assert.equal(agentShortName({ n: null }), "Subagent (unknown)");
});

test("joinTooltip: a 2-request agent, count only", () => {
    const r = threeParallel();
    const t = buildTimeline(r.all);
    const a = agent(t, A);
    assert.equal(joinChipText(a), "#1 reported back (2 requests)");
    assert.equal(joinTooltip(a, null), [
        "#1 Explore: List folder files",
        "Finished and reported back to the main agent in this request.",
        "Made 2 API requests.",
        "Click: open in the Conversation View, filtered to #1",
    ].join("\n"));
});

test("joinTooltip: one request, singular", () => {
    const spawn = req({ toolUses: ["toolu_A"] });
    const a1 = req({ owner: A });
    const ret = req({ messages: [...launched([A]), handBack(A)] });
    const t = buildTimeline([spawn, a1, ret]);
    const a = agent(t, A);
    assert.equal(a.returnRowIndex, rowOf(t, ret));
    assert.equal(joinChipText(a), "#1 reported back (1 request)");
    assert.equal(joinTooltip(a, null).split("\n")[2], "Made 1 API request.");
});

test("a real-looking subagent first request with more than one message triggers nothing", () => {
    // The task plus a system-reminder block: what Claude Code sends, no request missing.
    const spawn = req({ toolUses: ["toolu_A"] });
    const first = [
        { role: "user", content: [{ type: "text", text: "<system-reminder>\nAs you answer, use this context.\n</system-reminder>" }] },
        { role: "user", content: [{ type: "text", text: "List the files in the folder." }] },
    ];
    const a1 = req({ owner: A, messages: first });
    const a2 = req({ owner: A, messages: [...first, { role: "assistant", content: "x" }, { role: "user", content: "y" }] });
    const ret = req({ messages: [...launched([A]), handBack(A)] });
    const t = buildTimeline([spawn, a1, a2, ret]);
    const a = agent(t, A);
    assert.equal("firstRequestsMissing" in a, false);
    assert.equal(joinTooltip(a, null).split("\n")[2], "Made 2 API requests.");
    assert.equal(spawnTooltip(a, null).split("\n")[1], "Started by the main agent in this request.");
});

test("spawn not in the buffer: counts the requests in the buffer, spawn tooltip has no started line", () => {
    const a1 = req({ owner: A });
    const a2 = req({ owner: A });
    const t = buildTimeline([a1, a2]);
    const a = t.agents[0];
    assert.equal(a.spawnRowIndex, null);
    assert.equal(spawnTooltip(a, null), [
        "#1 Subagent a43044fd",
        "Click: open in the Conversation View, filtered to #1",
    ].join("\n"));
    assert.equal(joinTooltip(a, null).split("\n")[2], "Made 2 API requests.");
});

test("no tooltip says 'at least' or 'no longer in the buffer'", () => {
    const r = threeParallel();
    const t = buildTimeline([...r.all, req({ owner: C }), req({ owner: C })]);
    for (const a of t.agents) {
        const text = spawnTooltip(a, null) + "\n" + joinTooltip(a, null) + "\n" + joinChipText(a);
        assert.equal(/at least|no longer|not in the buffer|Started earlier/.test(text), false, text);
    }
});

test("spawnTooltip: label, started line, click line; a nested agent names its parent", () => {
    const r = threeParallel();
    const t = buildTimeline(r.all);
    assert.equal(spawnTooltip(agent(t, A), null), [
        "#1 Explore: List folder files",
        "Started by the main agent in this request.",
        "Click: open in the Conversation View, filtered to #1",
    ].join("\n"));
    assert.equal(spawnTooltip({ ...agent(t, B), spawnRowIndex: 3 }, agent(t, A)).split("\n")[1], "Started by #1 in this request.");
    assert.equal(joinTooltip(agent(t, B), agent(t, A)).split("\n")[1], "Finished and reported back to #1 in this request.");
});

test("open branch: no join row, tooltips still build", () => {
    const r = threeParallel();
    const t = buildTimeline(r.all.filter(x => x !== r.retB));
    const b = agent(t, B);
    assert.equal(b.returnRowIndex, null);
    assert.equal(spawnTooltip(b, null).split("\n")[1], "Started by the main agent in this request.");
    assert.equal(joinTooltip(b, null).split("\n").length, 4);
});

// ---------- Characterisation tests (pin the behaviour before the SonarQube refactoring) ----------

test("promptOf: content shapes (string, array, null, undefined, object, number)", () => {
    const one = (content) => promptOf(bodyOf([{ role: "user", content }]));
    assert.deepEqual(one("Go"), { text: "Go", toolNames: [] });
    assert.deepEqual(one([userText("Go")]), { text: "Go", toolNames: [] });
    assert.deepEqual(one(null), { text: null, toolNames: [] });
    assert.deepEqual(one(undefined), { text: null, toolNames: [] });
    assert.deepEqual(one({ type: "text", text: "Go" }), { text: null, toolNames: [] });
    assert.deepEqual(one(5), { text: null, toolNames: [] });
    assert.deepEqual(one(""), { text: null, toolNames: [] });
    assert.deepEqual(one([]), { text: null, toolNames: [] });
});

test("promptOf: block shapes in the last user message", () => {
    const p = promptOf(bodyOf([{ role: "user", content: [
        "  a plain   string block ",
        null,
        7,
        { type: "image", source: {} },
        { type: "text", text: 42 },
        { type: "text" },
        { type: "text", text: "<system-reminder>only harness</system-reminder>" },
        { type: "text", text: "second\ntext" },
        { type: "tool_result", tool_use_id: 9 },
        { type: "tool_result" },
    ] }]));
    assert.deepEqual(p, { text: "a plain string block second text", toolNames: [] });
});

test("promptOf: body and message list shapes", () => {
    const none = { text: null, toolNames: [] };
    assert.deepEqual(promptOf({ requestBody: 12 }), none);
    assert.deepEqual(promptOf({ requestBody: "" }), none);
    assert.deepEqual(promptOf({ requestBody: "null" }), none);
    assert.deepEqual(promptOf({ requestBody: "0" }), none);
    assert.deepEqual(promptOf({ requestBody: "\"text\"" }), none);
    assert.deepEqual(promptOf({ requestBody: JSON.stringify({ messages: "hi" }) }), none);
    assert.deepEqual(promptOf(bodyOf([])), none);
    assert.deepEqual(promptOf(bodyOf([null, { role: "user", content: "found" }, null, { content: "no role" }])), { text: "found", toolNames: [] });
    assert.deepEqual(promptOf(undefined), none);
    assert.deepEqual(promptOf("string request"), none);
});

test("promptOf: which assistant message names the tools", () => {
    const names = (messages) => promptOf(bodyOf(messages)).toolNames;
    // No assistant message before the user message.
    assert.deepEqual(names([{ role: "user", content: [toolResult("t1")] }]), []);
    // The assistant message after the user message does not count.
    assert.deepEqual(names([{ role: "user", content: [toolResult("t1")] }, { role: "assistant", content: [toolUse("t1", "Bash")] }]), []);
    // Assistant content as a string.
    assert.deepEqual(names([{ role: "assistant", content: "text" }, { role: "user", content: [toolResult("t1")] }]), []);
    // The nearest assistant message before it, skipping null and other roles; an earlier one is not used.
    assert.deepEqual(names([
        { role: "assistant", content: [toolUse("t1", "Old")] },
        { role: "assistant", content: [toolUse("t2", "Read")] },
        null,
        { role: "system", content: "note" },
        { role: "user", content: [toolResult("t1"), toolResult("t2")] },
    ]), ["Read"]);
    // tool_use blocks without a string id or name, other block types and null blocks are ignored.
    assert.deepEqual(names([
        { role: "assistant", content: [null, { type: "text", id: "t1", name: "NotATool" }, { type: "tool_use", id: 1, name: "Num" }, { type: "tool_use", id: "t2", name: 5 }, toolUse("t3", "Grep")] },
        { role: "user", content: [toolResult("t1"), toolResult("t2"), toolResult("t3")] },
    ]), ["Grep"]);
    // The result order decides the name order; a later tool_use with the same id wins.
    assert.deepEqual(names([
        { role: "assistant", content: [toolUse("t1", "Bash"), toolUse("t2", "Read"), toolUse("t1", "Edit")] },
        { role: "user", content: [toolResult("t2"), toolResult("t1")] },
    ]), ["Read", "Edit"]);
});

test("promptOf: the result is cached per request object", () => {
    const r = bodyOf([{ role: "user", content: "cached" }]);
    assert.equal(promptOf(r), promptOf(r));
    assert.notEqual(promptOf(null), promptOf(null));
});

test("agent labels: from the dropdown entry, and Subagent (unknown)", () => {
    const t = buildTimeline([req({}), req({ owner: A }), req({ owner: OWNER_UNKNOWN })]);
    assert.deepEqual(t.agents.map(a => [a.key, a.n, a.label, a.filterValue]), [
        [A, 1, "#1 Subagent a43044fd", `agent:${A}`],
        [OWNER_UNKNOWN, null, "Subagent (unknown)", "unknown-subagent"],
    ]);
});

test("columns: a branch that starts on the row where another returns overlaps it (inclusive ends)", () => {
    const spawnA = req({ toolUses: ["toolu_A"] });
    const a1 = req({ owner: A });
    const runA = req({ messages: launched([A]) });
    const retA = req({ messages: [...launched([A]), handBack(A)], toolUses: ["toolu_B"] });
    const b1 = req({ owner: B });
    const runB = req({ messages: [...launched([A]), handBack(A), ...launched([B])] });
    const retB = req({ messages: [...launched([A]), handBack(A), ...launched([B]), handBack(B)] });
    const t = buildTimeline([spawnA, a1, runA, retA, b1, runB, retB]);
    const a = agent(t, A);
    const b = agent(t, B);
    assert.equal(a.endRowIndex, b.startRowIndex);
    assert.deepEqual([a.column, b.column], [1, 2]);
    assert.equal(t.columns, 3);
});

test("columns: three overlapping branches take columns 1, 2 and 3; the rows follow their agent", () => {
    const r = threeParallel();
    const t = buildTimeline(r.all);
    assert.deepEqual(t.agents.map(a => [a.agentId, a.column]), [[A, 1], [B, 2], [C, 3]]);
    assert.equal(t.columns, 4);
    assert.deepEqual(t.rows.map(row => row.column), t.rows.map(row => row.owner === OWNER_MAIN ? 0 : agent(t, row.owner).column));
});

test("buildTimeline: input that is not an array, null entries and error rows", () => {
    assert.deepEqual(buildTimeline(null), { rows: [], agents: [], dividers: [], columns: 1 });
    assert.deepEqual(buildTimeline("x"), { rows: [], agents: [], dividers: [], columns: 1 });
    const failed = req({ statusCode: 500 });
    const noStatus = req({ extra: { statusCode: undefined, error: "boom", inputTokens: "10", model: "" } });
    const t = buildTimeline([null, failed, noStatus]);
    assert.deepEqual(t.rows.map(row => [row.status, row.isError, row.model]), [[500, true, "claude-sonnet-5-5"], [null, true, null]]);
    assert.equal(t.rows[1].tokens.input, 0);
});

test("stripHarness patterns: String.raw gives the same regex source as the escaped template strings", () => {
    // The tag lists as in timeline-model.js (HARNESS_ELEMENTS and HARNESS_WRAPPERS).
    const elements = ["system-reminder", "local-command-caveat", "local-command-stdout", "local-command-stderr", "command-message", "bash-stdout", "bash-stderr"];
    const wrappers = ["command-name", "command-args", "bash-input"];
    for (const tag of elements) {
        assert.equal(new RegExp(String.raw`<${tag}\b[^>]*>[\s\S]*?</${tag}>`, "g").source, new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, "g").source);
        assert.equal(new RegExp(String.raw`<${tag}\b[^>]*>[\s\S]*$`).source, new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*$`).source);
        // Behaviour: the closed element is removed, an unclosed one removes the rest, a longer tag name stays.
        assert.equal(stripHarness(`keep <${tag} a="1">x\ny</${tag}> this`), "keep this");
        assert.equal(stripHarness(`keep <${tag}>rest of\ntext`), "keep");
        assert.equal(stripHarness(`<${tag}x>stays</${tag}x>`), `<${tag}x>stays</${tag}x>`);
    }
    for (const tag of wrappers) {
        assert.equal(new RegExp(String.raw`</?${tag}\b[^>]*>`, "g").source, new RegExp(`</?${tag}\\b[^>]*>`, "g").source);
        assert.equal(stripHarness(`<${tag}>typed</${tag}>`), "typed");
    }
});

test("no chip or tooltip text contains an em dash", () => {
    const r = threeParallel();
    const t = buildTimeline(r.all);
    for (const a of t.agents) {
        for (const text of [joinChipText(a), joinTooltip(a, null), spawnTooltip(a, null)]) {
            assert.equal(text.includes("\u2014"), false, text);
        }
    }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
