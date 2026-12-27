// Tests for the Cost page's data model (CodingAgentExplorer/wwwroot/js/cost-model.js) and the shared
// token helper (CodingAgentExplorer/wwwroot/js/tokens.js). Hand-made requests shaped like real
// captures (streaming SSE events with usage in message_start and message_delta). No app, no network,
// no API key.
//
//   node scripts/test-cost.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import {
    PROMPT_WORDS_LENGTH, RESET_MIN_LOST, TOP_PROMPTS, breakdownOf, buildPrompts, cacheResetOf, contextChartOf, describeCaching,
    describePay, listSessions, placeResetLabels, requestRowsOf, summarizeSession, timeOf,
} from "../CodingAgentExplorer/wwwroot/js/cost-model.js";
import {
    MIN_PAIR_CHARS, MIN_RATIO_PAIRS, cacheReadMultiplierOf, cachingEffect, estimateSize, measureCharsPerToken,
    messageCharsOf, requestCost, requestTokens, totalInput, usageDetailsOf,
} from "../CodingAgentExplorer/wwwroot/js/tokens.js";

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

const MAIN = "main";
const SUB_A = "a43044fde4b2bc293";
const SUB_B = "a852c6bfa4c4e8340";
const SESSION_1 = "11111111-2222-3333-4444-555555555555";
const SESSION_2 = "66666666-7777-8888-9999-000000000000";

let nextId = 1;
let clock = Date.parse("2026-12-19T09:00:00Z");

function system(subagent) {
    return [
        { type: "text", text: `x-anthropic-billing-header: cc_version=2.1.351.11a; cc_entrypoint=cli;${subagent ? " cc_is_subagent=true;" : ""}` },
        { type: "text", text: "You are Claude Code." },
    ];
}

// Streaming events as the proxy stores them: usage in message_start (input side) and in the final
// message_delta (output side, plus any extra fields the test passes in).
function sse({ input, cacheWrite, cacheRead, output, startExtra = {}, deltaExtra = {} }) {
    return [
        { eventType: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "msg_1", usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: 1, ...startExtra } } }) },
        { eventType: "content_block_start", data: JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) },
        { eventType: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: output, ...deltaExtra } }) },
        { eventType: "message_stop", data: JSON.stringify({ type: "message_stop" }) },
    ];
}

function req({
    owner = MAIN, session = SESSION_1, messages = [{ role: "user", content: "hi" }], model = "claude-sonnet-5-5",
    usage = { input: 4, cacheWrite: 1000, cacheRead: 0, output: 50 }, startExtra, deltaExtra,
    path = "/v1/messages?beta=true", timestamp, tools = [{ name: "Read" }], noUsage = false, extra = {},
} = {}) {
    clock += 1000;
    const headers = { "User-Agent": "claude-cli/2.1.351 (external, cli)", "x-api-key": "[REDACTED]" };
    if (session) headers["X-Claude-Code-Session-Id"] = session;
    if (owner !== MAIN) headers["x-claude-code-agent-id"] = owner;
    const r = {
        id: `r${nextId++}`,
        timestamp: timestamp ?? new Date(clock).toISOString(),
        method: "POST",
        path,
        model,
        statusCode: 200,
        isStreaming: true,
        requestHeaders: headers,
        requestBody: JSON.stringify({ model, system: system(owner !== MAIN), tools, messages }),
        inputTokens: noUsage ? null : usage.input,
        outputTokens: noUsage ? null : usage.output,
        cacheCreationInputTokens: noUsage ? null : usage.cacheWrite,
        cacheReadInputTokens: noUsage ? null : usage.cacheRead,
        sseEvents: noUsage ? [] : sse({ ...usage, startExtra, deltaExtra }),
        ...extra,
    };
    return r;
}

function userText(text) {
    return { role: "user", content: [{ type: "text", text }] };
}

function toolTurn(id, resultText) {
    return [
        { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: "README.md" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: resultText }, { type: "text", text: "<system-reminder>Remember things.</system-reminder>" }] },
    ];
}

// ---------- Sessions (moved from cost.js unchanged, plus time order inside a session) ----------

test("one session gives one entry", () => {
    const s = listSessions([req(), req()]);
    assert.equal(s.length, 1);
    assert.equal(s[0].id, SESSION_1);
    assert.equal(s[0].requests.length, 2);
});

test("two sessions are sorted by their first request", () => {
    const late = req({ session: SESSION_2, timestamp: "2026-12-19T10:00:00Z" });
    const early = req({ session: SESSION_1, timestamp: "2026-12-19T09:00:00Z" });
    const s = listSessions([late, early]);
    assert.deepEqual(s.map(x => x.id), [SESSION_1, SESSION_2]);
});

test("count_tokens, side requests and requests without a session id are left out", () => {
    const countTokens = req({ path: "/v1/messages/count_tokens" });
    const suggestion = req({ messages: [{ role: "user", content: "[SUGGESTION MODE: Suggest what the user might type.]" }] });
    const noSession = req({ session: null });
    const models = req({ path: "/v1/models" });
    models.method = "GET";
    const keep = req();
    const s = listSessions([countTokens, suggestion, noSession, models, keep]);
    assert.equal(s.length, 1);
    assert.deepEqual(s[0].requests.map(r => r.id), [keep.id]);
});

test("a bad or missing timestamp sorts last", () => {
    assert.equal(timeOf("not a date"), Number.POSITIVE_INFINITY);
    assert.equal(timeOf(null), Number.POSITIVE_INFINITY);
    const bad = req({ session: SESSION_1, timestamp: "garbage" });
    const good = req({ session: SESSION_2, timestamp: "2026-12-19T09:00:00Z" });
    assert.deepEqual(listSessions([bad, good]).map(x => x.id), [SESSION_2, SESSION_1]);
});

test("a session's first timestamp is its earliest request, whatever the buffer order", () => {
    const second = req({ timestamp: "2026-12-19T09:05:00Z" });
    const first = req({ timestamp: "2026-12-19T09:01:00Z" });
    const s = listSessions([second, first]);
    assert.equal(s[0].firstTimestamp, "2026-12-19T09:01:00Z");
});

test("requests inside a session are in time order, then buffer order", () => {
    const c = req({ timestamp: "2026-12-19T09:03:00Z" });
    const a = req({ timestamp: "2026-12-19T09:01:00Z" });
    const b1 = req({ timestamp: "2026-12-19T09:02:00Z" });
    const b2 = req({ timestamp: "2026-12-19T09:02:00Z" });
    const bad = req({ timestamp: "garbage" });
    const s = listSessions([bad, c, a, b1, b2]);
    assert.deepEqual(s[0].requests.map(r => r.id), [a.id, b1.id, b2.id, c.id, bad.id]);
});

test("listSessions accepts a missing or empty buffer", () => {
    assert.deepEqual(listSessions(undefined), []);
    assert.deepEqual(listSessions([]), []);
});

// ---------- Token helper ----------

test("total input is uncached input + cache read + cache write", () => {
    assert.equal(totalInput(4, 40000, 359), 40363);
    assert.equal(totalInput(null, undefined, 10), 10);
    const t = requestTokens(req({ usage: { input: 4, cacheWrite: 359, cacheRead: 40000, output: 12 } }));
    assert.deepEqual(t, { hasUsage: true, input: 4, cacheWrite: 359, cacheRead: 40000, totalInput: 40363, output: 12 });
});

test("a request without usage has hasUsage false and zeros", () => {
    const t = requestTokens(req({ noUsage: true }));
    assert.equal(t.hasUsage, false);
    assert.equal(t.totalInput, 0);
    assert.equal(t.output, 0);
});

test("usage details are null when the API did not send them", () => {
    const d = usageDetailsOf(req());
    assert.deepEqual(d, { thinkingTokens: null, cacheWrite5m: null, cacheWrite1h: null });
    assert.deepEqual(usageDetailsOf(req({ noUsage: true })), { thinkingTokens: null, cacheWrite5m: null, cacheWrite1h: null });
    assert.deepEqual(usageDetailsOf(null), { thinkingTokens: null, cacheWrite5m: null, cacheWrite1h: null });
});

test("thinking_tokens is read from the final message_delta", () => {
    const r = req({ usage: { input: 1, cacheWrite: 0, cacheRead: 0, output: 300 }, deltaExtra: { output_tokens_details: { thinking_tokens: 120 } } });
    assert.equal(usageDetailsOf(r).thinkingTokens, 120);
});

test("the cache_creation split is read from message_start, and a later message_delta wins", () => {
    const r = req({ startExtra: { cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 100 } } });
    assert.deepEqual(usageDetailsOf(r), { thinkingTokens: null, cacheWrite5m: 900, cacheWrite1h: 100 });
    const r2 = req({
        startExtra: { cache_creation: { ephemeral_5m_input_tokens: 900, ephemeral_1h_input_tokens: 0 } },
        deltaExtra: { cache_creation: { ephemeral_5m_input_tokens: 950, ephemeral_1h_input_tokens: 0 } },
    });
    assert.equal(usageDetailsOf(r2).cacheWrite5m, 950);
});

test("usage details are read from a plain JSON response body", () => {
    const r = req({ noUsage: true });
    r.isStreaming = false;
    r.responseBody = JSON.stringify({ id: "msg_1", usage: { input_tokens: 3, output_tokens: 40, output_tokens_details: { thinking_tokens: 10 }, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 70 } } });
    assert.deepEqual(usageDetailsOf(r), { thinkingTokens: 10, cacheWrite5m: 0, cacheWrite1h: 70 });
});

test("bad SSE data and a bad body are ignored", () => {
    const r = req();
    r.sseEvents = [{ eventType: "message_delta", data: "{not json usage" }];
    assert.equal(usageDetailsOf(r).thinkingTokens, null);
    const r2 = req({ noUsage: true });
    r2.responseBody = "usage, but not JSON";
    assert.equal(usageDetailsOf(r2).thinkingTokens, null);
});

test("message characters: text, thinking, tool input values and tool results; no images or JSON overhead", () => {
    const r = req({
        messages: [
            { role: "user", content: "abcde" },                                                    // 5
            { role: "assistant", content: [
                { type: "thinking", thinking: "xyz", signature: "SIGNATURE-NOT-COUNTED" },         // 3
                { type: "text", text: "1234" },                                                    // 4
                { type: "tool_use", id: "t1", name: "Read", input: { file_path: "ab", limit: 10, flags: [true] } }, // 2 + 2 + 4
            ] },
            { role: "user", content: [
                { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "123456" }, { type: "image", source: { type: "base64", data: "AAAAAAAAAA" } }] }, // 6
                { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBBBBBBBBBBBBBB" } },
            ] },
        ],
    });
    assert.equal(messageCharsOf(r), 5 + 3 + 4 + 8 + 6);
    assert.equal(messageCharsOf({ requestBody: "not json" }), null);
    assert.equal(messageCharsOf({ requestBody: JSON.stringify({ model: "m" }) }), null);
});

// A main-thread conversation that grows by one user message of `chars` characters and `tokens` tokens
// per request (append-only, like Claude Code).
function growing(count, { chars = 1200, tokens = 300, model = "claude-sonnet-5-5", owner = MAIN, start = 1000 } = {}) {
    const list = [];
    const messages = [];
    for (let i = 0; i < count; i++) {
        messages.push(userText("x".repeat(chars)));
        const total = start + tokens * i;
        list.push(req({ owner, model, messages: [...messages], usage: { input: 5, cacheWrite: 95, cacheRead: total - 100, output: 10 } }));
    }
    return list;
}

test("the ratio pools the usable pairs: (characters added) / (total input growth)", () => {
    const list = growing(4, { chars: 1200, tokens: 300 }); // 3 pairs, each 4 characters per token
    const r = measureCharsPerToken(list).get("claude-sonnet-5-5");
    assert.equal(r.pairs, 3);
    assert.equal(r.ratio, 4);
    assert.equal(r.min, 4);
    assert.equal(r.max, 4);
    assert.equal(r.chars, 3600);
    assert.equal(r.tokens, 900);
});

test("pooling weights big pairs: two pairs of 1,000 and 9,000 characters", () => {
    const a = req({ messages: [userText("start")], usage: { input: 0, cacheWrite: 1000, cacheRead: 0, output: 1 } });
    const b = req({ messages: [userText("start"), userText("y".repeat(1000))], usage: { input: 0, cacheWrite: 1000, cacheRead: 1000, output: 1 } }); // 1,000 chars / 1,000 tokens = 1
    const c = req({ messages: [userText("start"), userText("y".repeat(1000)), userText("z".repeat(9000))], usage: { input: 0, cacheWrite: 3000, cacheRead: 2000, output: 1 } }); // 9,000 / 3,000 = 3
    const r = measureCharsPerToken([a, b, c], { minPairs: 1 }).get("claude-sonnet-5-5");
    assert.equal(r.pairs, 2);
    assert.equal(r.ratio, 10000 / 4000);
    assert.equal(r.min, 1);
    assert.equal(r.max, 3);
});

test(`pairs that add fewer than ${MIN_PAIR_CHARS} characters are left out`, () => {
    const r = measureCharsPerToken(growing(4, { chars: MIN_PAIR_CHARS - 1, tokens: 100 }));
    assert.equal(r.size, 0);
    assert.equal(measureCharsPerToken(growing(4, { chars: 400, tokens: 100 }), { minChars: 400 }).get("claude-sonnet-5-5").ratio, 4);
});

test("a pair where an earlier message changed is left out (not append-only)", () => {
    const list = growing(4);
    const third = list[2];
    const body = JSON.parse(third.requestBody);
    body.messages[0] = userText("edited");
    third.requestBody = JSON.stringify(body);
    // Pairs: 0-1 ok, 1-2 first message changed, 2-3 first message differs from 2 again.
    assert.equal(measureCharsPerToken(list, { minPairs: 1 }).get("claude-sonnet-5-5").pairs, 1);
});

test("a moved cache_control marker does not break the append-only check", () => {
    const list = growing(4);
    const second = list[1];
    const body = JSON.parse(second.requestBody);
    body.messages[0].content[0].cache_control = { type: "ephemeral" };
    second.requestBody = JSON.stringify(body);
    assert.equal(measureCharsPerToken(list).get("claude-sonnet-5-5").pairs, 3);
});

test("pairs that add images, hidden thinking or unknown blocks are left out", () => {
    const base = [userText("start")];
    const big = "w".repeat(2000);
    const added = [
        { role: "user", content: [{ type: "text", text: big }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
        { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: big }] },
        { role: "assistant", content: [{ type: "redacted_thinking", data: "xx" }, { type: "text", text: big }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: big }, { type: "image", source: { type: "base64", data: "AA" } }] }] },
        { role: "assistant", content: [{ type: "server_tool_use", id: "s", name: "web_search", input: { query: big } }] },
    ];
    for (const extra of added) {
        const a = req({ messages: base, usage: { input: 0, cacheWrite: 100, cacheRead: 0, output: 1 } });
        const b = req({ messages: [...base, extra], usage: { input: 0, cacheWrite: 900, cacheRead: 100, output: 1 } });
        assert.equal(measureCharsPerToken([a, b], { minPairs: 1 }).size, 0, JSON.stringify(extra).slice(0, 60));
    }
    // Thinking with its text is countable.
    const a = req({ messages: base, usage: { input: 0, cacheWrite: 100, cacheRead: 0, output: 1 } });
    const b = req({ messages: [...base, { role: "assistant", content: [{ type: "thinking", thinking: big, signature: "sig" }] }], usage: { input: 0, cacheWrite: 500, cacheRead: 100, output: 1 } });
    assert.equal(measureCharsPerToken([a, b], { minPairs: 1 }).get("claude-sonnet-5-5").ratio, 4);
});

test(`fewer than ${MIN_RATIO_PAIRS} pairs gives no ratio (fall back to characters)`, () => {
    const r = measureCharsPerToken(growing(MIN_RATIO_PAIRS)).get("claude-sonnet-5-5");
    assert.equal(r.pairs, MIN_RATIO_PAIRS - 1);
    assert.equal(r.ratio, null);
    assert.equal(measureCharsPerToken(growing(2), { minPairs: 1 }).get("claude-sonnet-5-5").ratio, 4);
    assert.equal(measureCharsPerToken([]).size, 0);
});

test("the ratio is measured per model, and pairs never mix agents", () => {
    const main = growing(4, { chars: 1200, tokens: 300, model: "claude-opus-5-5" });
    const sub = growing(4, { chars: 1500, tokens: 500, model: "claude-haiku-5-5", owner: SUB_A, start: 500 });
    // Interleave in time: main, sub, main, sub ...
    const list = [];
    for (let i = 0; i < 4; i++) list.push(main[i], sub[i]);
    const ratios = measureCharsPerToken(list);
    assert.equal(ratios.get("claude-opus-5-5").ratio, 4);
    assert.equal(ratios.get("claude-haiku-5-5").ratio, 3);
});

test("pairs where the system prompt, tools or model changed, or where tokens shrank, are left out", () => {
    const list = growing(5);
    const changeTools = list[2];
    changeTools.requestBody = JSON.stringify({ ...JSON.parse(changeTools.requestBody), tools: [{ name: "Read" }, { name: "Write" }] });
    // A compaction: fewer messages and fewer tokens than before.
    const compacted = req({ messages: [userText("summary")], usage: { input: 5, cacheWrite: 200, cacheRead: 0, output: 10 } });
    const r = measureCharsPerToken([...list, compacted]).get("claude-sonnet-5-5");
    // Pairs: 0-1 ok, 1-2 tools changed, 2-3 tools changed back, 3-4 ok, 4-compacted shrank.
    assert.equal(r.pairs, 2);
    assert.equal(r.ratio, null);
});

test("requests without usage are skipped when measuring", () => {
    const list = growing(4);
    list.splice(2, 0, req({ noUsage: true, messages: [userText("y")] }));
    assert.equal(measureCharsPerToken(list).get("claude-sonnet-5-5").pairs, 3);
});

test("estimateSize uses the ratio when there is one, else characters", () => {
    assert.deepEqual(estimateSize(1000, 4), { value: 250, unit: "tokens" });
    assert.deepEqual(estimateSize(1000, null), { value: 1000, unit: "characters" });
    assert.deepEqual(estimateSize(1000, 0), { value: 1000, unit: "characters" });
});

// ---------- Totals, one request and prompts ----------

// Prompt 1: a question with two tool turns. A subagent runs under prompt 2.
function realisticSession() {
    const p1 = "Summarize the README and list the open TODO items in the code";
    const p2 = "Now check which NuGet packages are out of date";
    const m1 = [userText(p1)];
    const m2 = [...m1, ...toolTurn("toolu_1", "README text ".repeat(50))];
    const m3 = [...m2, ...toolTurn("toolu_2", "TODO list ".repeat(20))];
    const m4 = [...m3, { role: "assistant", content: [{ type: "text", text: "Done." }] }, userText(p2)];
    return [
        req({ messages: m1, usage: { input: 4, cacheWrite: 20000, cacheRead: 0, output: 120 } }),
        req({ messages: m2, usage: { input: 3, cacheWrite: 900, cacheRead: 20000, output: 80 } }),
        req({ messages: m3, usage: { input: 3, cacheWrite: 400, cacheRead: 20900, output: 300 } }),
        req({ messages: m4, usage: { input: 6, cacheWrite: 50, cacheRead: 21300, output: 90 } }),
        req({ owner: SUB_A, messages: [userText("Check the packages")], usage: { input: 10, cacheWrite: 30000, cacheRead: 0, output: 500 } }),
        req({ owner: SUB_A, messages: [userText("Check the packages"), ...toolTurn("toolu_s", "dotnet list output")], usage: { input: 5, cacheWrite: 600, cacheRead: 30000, output: 200 } }),
    ];
}

test("the summary adds up what the API reported", () => {
    const [session] = listSessions(realisticSession());
    const s = summarizeSession(session);
    assert.equal(s.requests, 6);
    assert.equal(s.withoutUsage, 0);
    assert.equal(s.input, 4 + 3 + 3 + 6 + 10 + 5);
    assert.equal(s.cacheWrite, 20000 + 900 + 400 + 50 + 30000 + 600);
    assert.equal(s.cacheRead, 0 + 20000 + 20900 + 21300 + 0 + 30000);
    assert.equal(s.totalInput, s.input + s.cacheWrite + s.cacheRead);
    assert.equal(s.output, 120 + 80 + 300 + 90 + 500 + 200);
    assert.equal(Math.round(s.cacheHitPercent * 100) / 100, Math.round((s.cacheRead / s.totalInput) * 10000) / 100);
});

test("thinking and the cache lifetime split are null when never reported", () => {
    const s = summarizeSession(listSessions(realisticSession())[0]);
    assert.equal(s.thinking, null);
    assert.equal(s.cacheWriteSplit, null);
});

test("thinking and the cache split are summed over the requests that reported them, with the count", () => {
    const list = [
        req({ usage: { input: 1, cacheWrite: 100, cacheRead: 0, output: 50 }, deltaExtra: { output_tokens_details: { thinking_tokens: 30 } }, startExtra: { cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 0 } } }),
        req({ usage: { input: 1, cacheWrite: 10, cacheRead: 100, output: 40 } }),
        req({ usage: { input: 1, cacheWrite: 5, cacheRead: 110, output: 20 }, deltaExtra: { output_tokens_details: { thinking_tokens: 0 } } }),
    ];
    const s = summarizeSession(listSessions(list)[0]);
    assert.deepEqual(s.thinking, { tokens: 30, reportedIn: 2 });
    assert.deepEqual(s.cacheWriteSplit, { m5: 100, h1: 0, reportedIn: 1 });
});

test("requests without usage are counted but not summed", () => {
    const list = [req({ usage: { input: 1, cacheWrite: 100, cacheRead: 0, output: 50 } }), req({ noUsage: true })];
    const s = summarizeSession(listSessions(list)[0]);
    assert.equal(s.requests, 2);
    assert.equal(s.withoutUsage, 1);
    assert.equal(s.totalInput, 101);
});

test("cache hit is null when there is no input", () => {
    const s = summarizeSession(listSessions([req({ noUsage: true })])[0]);
    assert.equal(s.cacheHitPercent, null);
    assert.deepEqual(s.topPrompts, []);
    assert.deepEqual(s.rows, []);
    assert.equal(s.largestRowIndex, -1);
    assert.equal(s.caching, null);
});

test("prompts: tool results and harness text do not start a prompt; subagents count under the prompt they ran in", () => {
    const list = realisticSession();
    const prompts = buildPrompts(listSessions(list)[0].requests);
    assert.equal(prompts.length, 2);
    assert.deepEqual(prompts.map(p => p.number), [1, 2]);
    assert.deepEqual(prompts[0].requestIds, [list[0].id, list[1].id, list[2].id]);
    assert.deepEqual(prompts[1].requestIds, [list[3].id, list[4].id, list[5].id]);
    assert.equal(prompts[1].text, "Now check which NuGet packages are out of date");
});

test("requests before the first prompt in the buffer go into an unnumbered group", () => {
    // The buffer starts in the middle of a prompt: only tool-result turns.
    const m = [userText("Earlier prompt"), ...toolTurn("toolu_9", "result")];
    const first = req({ messages: m });
    // The same last user message (tool result) does not start a prompt, but "Earlier prompt" is not the
    // last user message, so the first request has no prompt text.
    const second = req({ messages: [...m, { role: "assistant", content: "ok" }, userText("Next prompt")] });
    const prompts = buildPrompts([first, second]);
    assert.deepEqual(prompts.map(p => p.number), [null, 1]);
    assert.equal(prompts[0].text, null);
});

// The requests of a session where the same text is sent again and again, one prompt id per entry
// (null for a request without the header).
function samePromptSession(promptIds, text = "Here is the same long text") {
    const messages = [];
    return promptIds.map((promptId, i) => {
        messages.push(userText(text));
        const r = withPromptId(req({ messages, usage: { input: 5000, cacheWrite: 0, cacheRead: i * 5000, output: 10 } }), promptId);
        messages.push({ role: "assistant", content: [{ type: "text", text: "Noted." }] });
        return r;
    });
}

function withPromptId(r, promptId) {
    if (promptId) r.requestHeaders["x-claude-code-prompt-id"] = promptId;
    return r;
}

function promptNumbersOf(list) {
    return contextChartOf(listSessions(list)[0].requests).bars.map(b => b.promptNumber);
}

test("the same text with a new prompt id is a new prompt, in the chart and in the prompts list", () => {
    const s = summarizeSession(listSessions(samePromptSession(["p1", "p2", "p3", "p4", "p5"]))[0]);
    assert.deepEqual(s.context.bars.map(b => b.promptNumber), [1, 2, 3, 4, 5]);
    assert.ok(s.context.bars.every(b => b.promptStart));
    assert.equal(s.promptCount, 5);
    assert.deepEqual(s.topPrompts.map(p => p.number), [1, 2, 3, 4, 5]); // in prompt order
    assert.ok(s.topPrompts.every(p => p.requestCount === 1));
});

test("several requests with the same prompt id are one prompt, also when text arrives with a tool result", () => {
    const list = realisticSession();
    list.forEach((r, i) => withPromptId(r, i < 3 ? "p1" : "p2"));
    assert.deepEqual(promptNumbersOf(list), [1, 1, 1, 2]);
    const m = [userText("Use the skill"), ...toolTurn("toolu_1", "Loading")];
    m.at(-1).content.push({ type: "text", text: "Instructions of the skill" });
    const skill = [withPromptId(req({ messages: [m[0]] }), "p1"), withPromptId(req({ messages: m }), "p1")];
    assert.deepEqual(promptNumbersOf(skill), [1, 1]);
});

test("without a prompt id the text decides: the same text is one prompt, new text starts one", () => {
    const list = samePromptSession([null, null, null]);
    list.push(req({ messages: [userText("Something else")] }));
    assert.deepEqual(promptNumbersOf(list), [1, 1, 1, 2]);
});

test("a new prompt id on text the user did not type does not start a prompt", () => {
    const typed = [userText("Start the agents"), { role: "assistant", content: "Started." }];
    const task = `<task-notification>\n<task-id>${SUB_A}</task-id>\n</task-notification>`;
    const later = [
        [...typed, userText(`Another Claude session sent a message:\n<agent-message from="${SUB_A}">\nReport.\n</agent-message>`)],
        [...typed, userText(task)],
        // As a system message: the last user message is still the typed prompt, already answered.
        [...typed, { role: "system", content: [{ type: "text", text: `[SYSTEM NOTIFICATION - NOT USER INPUT]\n${task}` }] }],
        [...typed, ...toolTurn("toolu_1", "result")],
    ];
    const list = [typed.slice(0, 1), ...later].map((messages, i) => withPromptId(req({ messages }), `p${i + 1}`));
    assert.deepEqual(promptNumbersOf(list), [1, 1, 1, 1, 1]);
});

test("the same prompt sent again starts a prompt with a system message after it, and after a notification", () => {
    const first = [userText("Go on")];
    const answered = [...first, { role: "assistant", content: "Done." }];
    const note = { role: "system", content: "Environment note" };
    const list = [first, [...answered, note], [...answered, note, userText("Go on"), note]]
        .map((messages, i) => withPromptId(req({ messages }), `p${i + 1}`));
    assert.deepEqual(promptNumbersOf(list), [1, 1, 2]);
});

test("title and suggestion requests without a prompt id do not start a prompt between two equal prompts", () => {
    const [a, b] = samePromptSession(["p1", "p2"]);
    const side = req({ messages: [userText("[SUGGESTION MODE: Suggest what the user might type next.]")] });
    const title = req({ messages: [userText("Name this session")] });
    title.requestHeaders["x-claude-code-request-class"] = "auxiliary";
    assert.deepEqual(promptNumbersOf([a, side, title, b]), [1, 2]);
});

test("top prompts: in prompt order, with sent and pay, subagents included, largest request", () => {
    const list = realisticSession();
    const s = summarizeSession(listSessions(list)[0]);
    const p2 = (6 + 50 + 21300 + 90) + (10 + 30000 + 0 + 500) + (5 + 600 + 30000 + 200);
    const p1 = (4 + 20000 + 0 + 120) + (3 + 900 + 20000 + 80) + (3 + 400 + 20900 + 300);
    assert.deepEqual(s.topPrompts.map(p => p.number), [1, 2]);
    assert.equal(s.topPrompts[0].tokens, p1);
    assert.equal(s.topPrompts[1].tokens, p2);
    assert.equal(s.topPrompts[1].sent, (6 + 50 + 21300) + (10 + 30000) + (5 + 600 + 30000));
    assert.equal(s.topPrompts[1].pay, list.slice(3).reduce((n, r) => n + requestCost(r).pay, 0));
    assert.equal(s.topPrompts[1].requestCount, 3);
    assert.equal(s.topPrompts[1].text, "Now check which NuGet packages are out of date");
    // The largest single request under prompt 2 is the subagent's second request.
    assert.equal(s.topPrompts[1].largest.tokens, 5 + 600 + 30000);
    assert.equal(s.topPrompts[1].largest.requestId, list[5].id);
    assert.deepEqual(Object.keys(s.topPrompts[1].largest).sort(), ["model", "requestId", "tokens"]);
    assert.equal(s.promptCount, 2);
});

test(`top prompts keeps only the ${TOP_PROMPTS} most expensive`, () => {
    const list = [];
    for (let i = 1; i <= 12; i++) {
        list.push(req({ messages: [userText(`Prompt number ${i}`)], usage: { input: 1, cacheWrite: i * 100, cacheRead: 0, output: 1 } }));
    }
    const s = summarizeSession(listSessions(list)[0]);
    assert.equal(s.topPrompts.length, TOP_PROMPTS);
    assert.deepEqual(s.topPrompts.slice(0, 3).map(p => p.number), [3, 4, 5]); // the two cheapest dropped, prompt order
    assert.equal(s.promptCount, 12);
});

test("the prompt text is cut to its first words", () => {
    const long = "word ".repeat(40).trim();
    const s = summarizeSession(listSessions([req({ messages: [userText(long)] })])[0]);
    assert.ok(s.topPrompts[0].text.length <= PROMPT_WORDS_LENGTH + 1);
    assert.ok(s.topPrompts[0].text.endsWith("\u2026"));
    assert.equal(s.topPrompts[0].fullText, long);
});

// A Haiku 5.5 request with a 5-minute cache write.
function haiku(input, cacheWrite, cacheRead, output, messages) {
    return req({
        model: "claude-haiku-5-5", messages, usage: { input, cacheWrite, cacheRead, output },
        startExtra: { cache_creation: { ephemeral_5m_input_tokens: cacheWrite, ephemeral_1h_input_tokens: 0 } },
    });
}

test("you pay for: uncached + write x1.25 (1 h x2) + read x the model's multiplier + output x5", () => {
    const c = requestCost(haiku(10, 1000, 20000, 100));
    assert.equal(c.pay, 10 + 1250 + 2000 + 500);
    assert.equal(c.withoutCache, 21010 + 500);
    const hour = req({ usage: { input: 0, cacheWrite: 1000, cacheRead: 10000, output: 0 }, startExtra: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 } } });
    assert.equal(requestCost(hour).pay, 2000 + 500); // Sonnet 5.5 reads at 0.05
    // Thinking is inside the output and not added again.
    const thinking = req({ model: "claude-haiku-5-5", usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 100 }, deltaExtra: { output_tokens_details: { thinking_tokens: 80 } } });
    assert.equal(requestCost(thinking).pay, 500);
    assert.equal(requestCost(req({ model: "some-other-model" })), null);
    assert.equal(requestCost(req({ noUsage: true })), null);
});

test("the per-request and per-prompt numbers add up to the caching line's", () => {
    const list = [haiku(10, 40000, 0, 100, [userText("one")]), haiku(10, 500, 40000, 100, [userText("two")])];
    const s = summarizeSession(listSessions(list)[0]);
    assert.equal(s.rows.reduce((n, r) => n + r.pay, 0), s.caching.withCache);
    assert.equal(s.topPrompts.reduce((n, p) => n + p.pay, 0), s.caching.withCache);
    assert.equal(s.rows.reduce((n, r) => n + r.withoutCache, 0), s.caching.withoutCache);
    assert.deepEqual(s.context.bars.map(b => b.pay), s.rows.map(r => r.pay));
});

test("an unknown price gives null for the request and its whole prompt, never a partial sum", () => {
    const list = [haiku(10, 100, 0, 5, [userText("one")]), req({ model: "some-other-model", messages: [userText("one")] }), haiku(10, 100, 0, 5, [userText("two")])];
    const s = summarizeSession(listSessions(list)[0]);
    assert.deepEqual(s.rows.map(r => r.pay === null), [false, true, false]);
    assert.deepEqual(s.topPrompts.map(p => p.pay === null), [true, false]);
});

test("the pay line: cheaper, more, the same, unknown", () => {
    const line = (pay, withoutCache) => describePay({ totalInput: 51923, pay, withoutCache }).comparison;
    assert.equal(line(10000, 48000), "4.8x cheaper");
    assert.equal(line(13000, 10000), "1.3x more");
    assert.equal(line(10001, 10000), "same as without a cache");
    assert.equal(line(null, null), null);
    assert.deepEqual(describePay({ totalInput: 7, pay: null, withoutCache: null }), { sent: 7, pay: null, comparison: null });
});

test("request rows: one per request with usage, numbered in the session, subagents numbered in order", () => {
    const list = realisticSession();
    list.push(req({ noUsage: true })); // later in time, so request 7
    list.push(req({ owner: SUB_B, messages: [userText("Second agent")], usage: { input: 1, cacheWrite: 10, cacheRead: 0, output: 2 } }));
    const [session] = listSessions(list);
    const rows = requestRowsOf(session.requests);
    assert.equal(rows.length, 7);
    assert.deepEqual(rows.map(r => r.number), [1, 2, 3, 4, 5, 6, 8]);
    assert.deepEqual(rows.map(r => r.agent), ["main", "main", "main", "main", "subagent", "subagent", "subagent"]);
    assert.deepEqual(rows.map(r => r.agentNumber), [null, null, null, null, 1, 1, 2]);
    assert.equal(rows[0].totalInput, 4 + 20000);
    assert.equal(rows[0].cacheWrite5m, null);
    const s = summarizeSession(session);
    assert.equal(s.rows[s.largestRowIndex].id, list[5].id); // the subagent's 30,605-token request
});

// ---------- What caching did ----------

// A live session (2026-12-20, Sonnet 5.5, 14 requests), as one request with the same sums.
function liveSession() {
    return [req({
        model: "claude-sonnet-5-5",
        usage: { input: 30, cacheWrite: 124916, cacheRead: 295964, output: 3025 },
        startExtra: { cache_creation: { ephemeral_5m_input_tokens: 124916, ephemeral_1h_input_tokens: 0 } },
    })];
}

test("cache read multipliers per model, with date suffix and [1m] tag ignored; unknown models give null", () => {
    assert.equal(cacheReadMultiplierOf("claude-sonnet-5-5"), 0.05);
    assert.equal(cacheReadMultiplierOf("claude-opus-5-5[1m]"), 0.05);
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
        assert.equal(cacheReadMultiplierOf(id), 0.05);
        assert.equal(cacheReadMultiplierOf(`${id}[1m]`), 0.05);
        assert.equal(cacheReadMultiplierOf(`${id}-20261201`), 0.05);
    }
    assert.equal(cacheReadMultiplierOf("claude-fable-5-2"), 0.025);
    assert.equal(cacheReadMultiplierOf("claude-mythos-5-1"), 0.025);
    assert.equal(cacheReadMultiplierOf("claude-haiku-4-5-20251001"), 0.1);
    assert.equal(cacheReadMultiplierOf("Claude-Opus-5"), 0.1);
    assert.equal(cacheReadMultiplierOf("claude-sonnet-6"), null);
    assert.equal(cacheReadMultiplierOf("gpt-5"), null);
    assert.equal(cacheReadMultiplierOf(undefined), null);
});

test("a live session: caching saved about 57%, cache writes about 84% of what remained", () => {
    const c = cachingEffect(liveSession());
    assert.equal(c.computable, true);
    assert.equal(c.withoutCache, 420910 + 3025 * 5);
    assert.ok(Math.abs(c.withCache - (30 + 124916 * 1.25 + 295964 * 0.05 + 3025 * 5)) < 1e-6);
    assert.ok(Math.abs(c.saved - 250000) < 500);
    assert.equal(Math.round(c.savedPercent), 57);
    assert.equal(Math.round((c.parts.cacheWrite / c.withCache) * 100), 84);
    assert.equal(c.assumedLifetime, 0);
    const text = describeCaching(c);
    assert.deepEqual(text, { headline: "Caching saved about 57% compared with sending everything without a cache." });
});

test("the same per request or summed: the effect adds up over requests", () => {
    const list = [
        req({ usage: { input: 10, cacheWrite: 1000, cacheRead: 0, output: 20 }, startExtra: { cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 } } }),
        req({ usage: { input: 10, cacheWrite: 200, cacheRead: 1000, output: 20 }, startExtra: { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200 } } }),
    ];
    const c = cachingEffect(list);
    assert.equal(c.withoutCache, (1010 + 100) + (1210 + 100));
    assert.equal(c.withCache, (10 + 1250 + 100) + (10 + 400 + 50 + 100));
});

test("a cache write without the lifetime split counts at the 5-minute price and is counted", () => {
    const c = cachingEffect([req({ usage: { input: 0, cacheWrite: 1000, cacheRead: 0, output: 0 } })]);
    assert.equal(c.parts.cacheWrite, 1250);
    assert.equal(c.assumedLifetime, 1);
});

test("caching that has not paid off yet is described as a cost", () => {
    const c = cachingEffect([req({ usage: { input: 0, cacheWrite: 10000, cacheRead: 0, output: 0 }, startExtra: { cache_creation: { ephemeral_5m_input_tokens: 10000, ephemeral_1h_input_tokens: 0 } } })]);
    assert.equal(c.saved, -2500);
    const text = describeCaching(c);
    assert.equal(text.headline, "Caching cost about 25% more than sending everything without a cache.");
});

test("an unknown model: the effect cannot be computed and the model is named", () => {
    const c = cachingEffect([...liveSession(), req({ model: "some-other-model" })]);
    assert.equal(c.computable, false);
    assert.deepEqual(c.unknownModels, ["some-other-model"]);
    assert.equal(describeCaching(c).headline, "What caching saved cannot be computed: some-other-model is not known to this page.");
    assert.equal(cachingEffect([req({ noUsage: true })]), null);
    assert.equal(describeCaching(null), null);
});

test("breakdown without reported thinking: thinking is null and inside what we get back", () => {
    const s = summarizeSession(listSessions(realisticSession())[0]);
    const [send, thinking, back] = breakdownOf(s);
    assert.equal(send.tokens, s.totalInput);
    assert.equal(thinking.tokens, null);
    assert.equal(thinking.percent, null);
    assert.equal(back.tokens, s.output);
    assert.equal(Math.round(send.percent + back.percent), 100);
});

test("breakdown with reported thinking takes it out of what we get back", () => {
    const list = [req({ usage: { input: 0, cacheWrite: 600, cacheRead: 0, output: 400 }, deltaExtra: { output_tokens_details: { thinking_tokens: 150 } } })];
    const [send, thinking, back] = breakdownOf(summarizeSession(listSessions(list)[0]));
    assert.deepEqual([send.tokens, thinking.tokens, back.tokens], [600, 150, 250]);
    assert.deepEqual([send.percent, thinking.percent, back.percent], [60, 15, 25]);
});

test("the summary includes the measured ratio and the caching effect", () => {
    const s = summarizeSession(listSessions(growing(4))[0]);
    assert.equal(s.caching.computable, true);
    assert.equal(s.ratios.get("claude-sonnet-5-5").ratio, 4);
});

// ---------- What did the cache save?: context growth and cache resets ----------

test("normal growth is not a reset: each request reads what the previous one read plus wrote", () => {
    const ctx = contextChartOf(listSessions(realisticSession())[0].requests);
    assert.equal(ctx.bars.length, 4);
    assert.deepEqual(ctx.bars.map(b => b.reset), [null, null, null, null]);
    assert.equal(ctx.maxTotalInput, 6 + 50 + 21300);
});

test("the session's first request is never a reset, even when it reads nothing", () => {
    const ctx = contextChartOf([req({ usage: { input: 4, cacheWrite: 5000, cacheRead: 0, output: 10 } })]);
    assert.equal(ctx.bars.length, 1);
    assert.equal(ctx.bars[0].reset, null);
    assert.equal(cacheResetOf([], ctx.bars[0]), null);
});

test("a reset after a model switch says the model changed", () => {
    const list = [
        req({ messages: [userText("one")], usage: { input: 4, cacheWrite: 20000, cacheRead: 0, output: 50 } }),
        req({ messages: [userText("one"), { role: "assistant", content: "a" }, userText("two")], usage: { input: 4, cacheWrite: 300, cacheRead: 20000, output: 50 } }),
        req({ model: "claude-opus-5-5", messages: [userText("one"), { role: "assistant", content: "a" }, userText("two"), { role: "assistant", content: "b" }, userText("three")], usage: { input: 4, cacheWrite: 20400, cacheRead: 0, output: 50 } }),
    ];
    const ctx = contextChartOf(listSessions(list)[0].requests);
    assert.deepEqual(ctx.bars.map(b => b.reset?.cause ?? null), [null, null, "model"]);
    assert.equal(ctx.bars[2].reset.label, "Cache reset: model changed");
});

test("a reset with the same model says the cause is unknown", () => {
    const prev = { model: "claude-sonnet-5-5", cacheRead: 20000, cacheWrite: 400 };
    const row = { model: "claude-sonnet-5-5", cacheRead: 12000, cacheWrite: 9000 };
    assert.deepEqual(cacheResetOf([prev], row), { cause: "unknown", label: "Cache reset: cause unknown" });
    // Reading exactly what the previous request read plus wrote, or more, is not a reset.
    assert.equal(cacheResetOf([prev], { ...row, cacheRead: 20400 }), null);
    assert.equal(cacheResetOf([prev], { ...row, cacheRead: 20500 }), null);
    // A missing model name is not counted as a model change.
    assert.equal(cacheResetOf([{ ...prev, model: null }], row).cause, "unknown");
    assert.equal(cacheResetOf([prev], { ...row, model: null }).cause, "unknown");
});

// A /compact, with the numbers from a live session (2026-12-26): the summary request reads everything,
// the next request still reads the start (tools and system prompt) and writes the summary.
function compactedSession({ header, model = "claude-haiku-5-5", askForSummary = true } = {}) {
    const ask = askForSummary ? "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools." : "two";
    const list = [
        req({ model: "claude-haiku-5-5", messages: [userText("one")], usage: { input: 4, cacheWrite: 12994, cacheRead: 36286, output: 114 } }),
        req({ model: "claude-haiku-5-5", messages: [userText("one"), { role: "assistant", content: "a" }, userText(ask)], usage: { input: 1895, cacheWrite: 116, cacheRead: 49280, output: 787 } }),
        req({ model, messages: [userText("This session is being continued from a previous conversation."), userText("Hi!")], usage: { input: 2, cacheWrite: model === "claude-haiku-5-5" ? 8030 : 37710, cacheRead: model === "claude-haiku-5-5" ? 29680 : 0, output: 49 } }),
        req({ model, messages: [userText("This session is being continued from a previous conversation."), userText("Hi!"), { role: "assistant", content: "b" }, userText("three")], usage: { input: 4, cacheWrite: 34, cacheRead: 37710, output: 49 } }),
    ];
    if (header) list[2].requestHeaders["x-claude-code-context-compacted"] = header;
    return contextChartOf(listSessions(list)[0].requests).bars.map(b => b.reset?.cause ?? null);
}

test("a reset after /compact says compacted, with or without Claude Code's hint header", () => {
    assert.deepEqual(compactedSession({ header: "manual" }), [null, null, "compacted", null]);
    assert.deepEqual(compactedSession(), [null, null, "compacted", null]);
    assert.deepEqual(compactedSession({ header: "auto", askForSummary: false }), [null, null, "compacted", null]);
    // No sign of a compaction: the cause stays unknown.
    assert.deepEqual(compactedSession({ askForSummary: false }), [null, null, "unknown", null]);
    const prev = { model: "claude-haiku-5-5", cacheRead: 49280, cacheWrite: 116 };
    const row = { model: "claude-haiku-5-5", cacheRead: 29680, cacheWrite: 8030 };
    assert.deepEqual(cacheResetOf([prev], row, { compacted: true }), { cause: "compacted", label: "Cache reset: compacted" });
    // A compaction that loses nothing from the cache is not a reset.
    assert.equal(cacheResetOf([prev], { ...row, cacheRead: 49396 }, { compacted: true }), null);
});

test("a switch to a new model right after /compact says the model changed", () => {
    assert.deepEqual(compactedSession({ header: "manual", model: "claude-sonnet-5-5" }), [null, null, "model", null]);
});

// Main-thread rows as contextChartOf sees them, for the per-model tests: [model, cacheRead, cacheWrite].
const rowsOf = (...specs) => specs.map(([model, cacheRead, cacheWrite], i) => ({ number: i + 1, model, cacheRead, cacheWrite }));
const resetsOf = (rows) => rows.map((row, i) => cacheResetOf(rows.slice(0, i), row)?.cause ?? null);

test("switch to a new model, then the next request of the same model reads it: one reset only", () => {
    const rows = rowsOf(
        ["claude-sonnet-5-5", 0, 20000],
        ["claude-sonnet-5-5", 20000, 400],
        ["claude-haiku-5-5", 0, 20500],    // first Haiku request: its own cache is empty
        ["claude-haiku-5-5", 20500, 300],  // reads all of it back
        ["claude-haiku-5-5", 20800, 200],
    );
    assert.deepEqual(resetsOf(rows), [null, null, "model", null, null]);
});

test("switch back to a warm model: no reset", () => {
    const rows = rowsOf(
        ["claude-sonnet-5-5", 0, 20000],
        ["claude-sonnet-5-5", 20000, 400],
        ["claude-haiku-5-5", 0, 20500],
        ["claude-sonnet-5-5", 20400, 600], // Sonnet's cache from request 2 is still there
    );
    assert.deepEqual(resetsOf(rows), [null, null, "model", null]);
});

test("switch back to a model whose cache was lost: a reset, cause unknown", () => {
    const rows = rowsOf(
        ["claude-sonnet-5-5", 0, 20000],
        ["claude-haiku-5-5", 0, 20500],
        ["claude-sonnet-5-5", 0, 21000],
    );
    assert.deepEqual(resetsOf(rows), [null, "model", "unknown"]);
});

test("a model new to the session that reads more than it writes is not a reset", () => {
    // For example a cache still warm from an earlier session with that model.
    const rows = rowsOf(["claude-sonnet-5-5", 0, 20000], ["claude-haiku-5-5", 19000, 600]);
    assert.deepEqual(resetsOf(rows), [null, null]);
});

test("the per-model rule through contextChartOf: earlier rows of another model do not count", () => {
    const list = [
        req({ messages: [userText("one")], usage: { input: 4, cacheWrite: 20000, cacheRead: 0, output: 50 } }),
        req({ model: "claude-haiku-5-5", messages: [userText("one"), { role: "assistant", content: "a" }, userText("two")], usage: { input: 4, cacheWrite: 20300, cacheRead: 0, output: 50 } }),
        req({ model: "claude-haiku-5-5", messages: [userText("one"), { role: "assistant", content: "a" }, userText("two"), { role: "assistant", content: "b" }, userText("three")], usage: { input: 4, cacheWrite: 100, cacheRead: 20300, output: 50 } }),
    ];
    const ctx = contextChartOf(listSessions(list)[0].requests);
    assert.deepEqual(ctx.bars.map(b => b.reset?.cause ?? null), [null, "model", null]);
});

// From a live test (2026-12-20): one switch from Sonnet to Haiku. The second Haiku request reads
// 1 token less than the first one read plus wrote: drift, not a reset.
test("live test: a Haiku request that reads 1 token less than the previous read plus write is not a reset", () => {
    const rows = rowsOf(
        ["claude-sonnet-5-5", 0, 77000],
        ["claude-sonnet-5-5", 77000, 8000],
        ["claude-haiku-5-5", 0, 86406],      // request 16, prompt 3: model changed
        ["claude-haiku-5-5", 86405, 51],     // request 17, prompt 4: flagged "cause unknown" today
        ["claude-haiku-5-5", 86487, 5],      // request 18, prompt 5: no reset
    );
    assert.deepEqual(resetsOf(rows), [null, null, "model", null, null]);
});

test(`a drop just under ${RESET_MIN_LOST} tokens is not a reset, a drop of ${RESET_MIN_LOST} is`, () => {
    assert.equal(RESET_MIN_LOST, 1000);
    const prev = { model: "claude-sonnet-5-5", cacheRead: 20000, cacheWrite: 400 };
    const row = { model: "claude-sonnet-5-5", cacheWrite: 500 };
    assert.equal(cacheResetOf([prev], { ...row, cacheRead: 20400 - 999 }), null);
    assert.equal(cacheResetOf([prev], { ...row, cacheRead: 20400 - 1000 })?.cause, "unknown");
    // The same threshold when the model name is missing.
    assert.equal(cacheResetOf([prev], { ...row, model: null, cacheRead: 20400 - 999 }), null);
    assert.equal(cacheResetOf([prev], { ...row, model: null, cacheRead: 20400 - 1000 })?.cause, "unknown");
});

// ---------- What did the cache save?: where the reset labels go ----------

const LABEL = "Cache reset: model changed"; // 26 characters
const PLACE = { width: 1000, charWidth: 6 };

test("reset labels: a lone reset gets the full label right of its marker", () => {
    const [p] = placeResetLabels([{ x: 300, label: LABEL }], PLACE);
    assert.deepEqual(p, { text: LABEL, anchor: "start", anchorX: 307, from: 307, to: 307 + 26 * 6 });
});

// No two labels overlap, and no label covers a marker.
function assertNoOverlap(markers, placed) {
    const spans = placed.filter(Boolean);
    for (let k = 0; k + 1 < spans.length; k++) assert.ok(spans[k].to <= spans[k + 1].from, "labels overlap");
    for (const p of spans) {
        for (const { x } of markers) assert.ok(!(p.from < x && x < p.to), `a label covers the marker at ${x}`);
    }
}

test("reset labels: two resets on neighbouring bars never overlap", () => {
    // The live-test layout: the first label moves left of its marker, the second goes right of its own.
    const markers = [{ x: 500, label: LABEL }, { x: 540, label: "Cache reset: cause unknown" }];
    const placed = placeResetLabels(markers, PLACE);
    assertNoOverlap(markers, placed);
    assert.deepEqual(placed.map(p => [p.text, p.anchor]), [[LABEL, "end"], ["Cache reset: cause unknown", "start"]]);
});

test("reset labels: a reset squeezed between two others gets no text, never an overlap", () => {
    const markers = [{ x: 500, label: LABEL }, { x: 510, label: LABEL }, { x: 520, label: LABEL }];
    const placed = placeResetLabels(markers, PLACE);
    assertNoOverlap(markers, placed);
    assert.deepEqual(placed.map(p => p?.text ?? null), [LABEL, null, LABEL]);
});

test("reset labels: the short \"reset\" when only that fits", () => {
    // Left of the first marker is the y axis (left: 450), right of it the next marker is close.
    const markers = [{ x: 500, label: LABEL }, { x: 560, label: LABEL }];
    const placed = placeResetLabels(markers, { ...PLACE, left: 450 });
    assertNoOverlap(markers, placed);
    assert.deepEqual(placed.map(p => p.text), ["reset", LABEL]);
});

test("reset labels: many resets close together never overlap", () => {
    const markers = Array.from({ length: 40 }, (_, i) => ({ x: 80 + i * 23, label: i % 2 ? LABEL : "Cache reset: cause unknown" }));
    assertNoOverlap(markers, placeResetLabels(markers, { ...PLACE, left: 74 }));
});

test("reset labels: near the right edge the label goes left of the marker", () => {
    const [p] = placeResetLabels([{ x: 990, label: LABEL }], PLACE);
    assert.equal(p.anchor, "end");
    assert.equal(p.anchorX, 983);
    assert.equal(p.from, 983 - 26 * 6);
});

test("subagent rows are left out, and do not count as the previous request", () => {
    const list = realisticSession();
    // A main-thread request after the subagent: compared with main request 4, not with the subagent.
    const m5 = [userText("Next"), { role: "assistant", content: "x" }, userText("And then")];
    list.push(req({ messages: m5, usage: { input: 3, cacheWrite: 100, cacheRead: 21350, output: 20 } }));
    const [session] = listSessions(list);
    const ctx = contextChartOf(session.requests);
    assert.equal(ctx.subagentRequests, 2);
    assert.equal(ctx.bars.length, 5);
    assert.ok(ctx.bars.every(b => b.agent === "main"));
    assert.equal(ctx.bars[4].reset, null);
    assert.deepEqual(ctx.bars.map(b => b.number), [1, 2, 3, 4, 7]);
});

test("prompt starts: the first bar of each numbered prompt", () => {
    const ctx = contextChartOf(listSessions(realisticSession())[0].requests);
    assert.deepEqual(ctx.bars.map(b => b.promptNumber), [1, 1, 1, 2]);
    assert.deepEqual(ctx.bars.map(b => b.promptStart), [true, false, false, true]);
});

test("no main-thread request with usage gives no bars", () => {
    const ctx = contextChartOf([req({ noUsage: true }), req({ owner: SUB_A, usage: { input: 1, cacheWrite: 10, cacheRead: 0, output: 1 } })]);
    assert.deepEqual(ctx.bars, []);
    assert.equal(ctx.maxTotalInput, 0);
    assert.equal(ctx.subagentRequests, 1);
    assert.deepEqual(contextChartOf(undefined), { bars: [], maxTotalInput: 0, subagentRequests: 0 });
});

test("the summary carries the cache chart data", () => {
    const s = summarizeSession(listSessions(realisticSession())[0]);
    assert.equal(s.context.bars.length, 4);
    assert.equal(s.context.subagentRequests, 2);
});

test("no em dash in the model's output", () => {
    const s = summarizeSession(listSessions(realisticSession())[0]);
    const text = JSON.stringify({ ...s, ratios: [...s.ratios] }) + JSON.stringify(breakdownOf(s))
        + JSON.stringify(describeCaching(s.caching)) + JSON.stringify(describeCaching(cachingEffect(liveSession())));
    assert.equal(text.includes("\u2014"), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
