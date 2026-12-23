// Tests for the Context page's data model (CodingAgentExplorer/wwwroot/js/context-model.js): the
// estimate of what a request is made of, and the chart layout. Hand-made requests with the wording that
// Claude Code uses for instruction files and notes. No app, no network, no API key.
//
//   node scripts/test-context.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import {
    MEDIA_CHARS, PARTS, aboutText, classifyNote, classifyUserText, contextSizeOf, layoutBars, partCharsOf, splitTokens,
} from "../CodingAgentExplorer/wwwroot/js/context-model.js";
import { listSessions } from "../CodingAgentExplorer/wwwroot/js/cost-model.js";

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

const SESSION = "11111111-2222-3333-4444-555555555555";
let nextId = 1;
let clock = Date.parse("2026-12-23T09:00:00Z");

const text = (t) => ({ type: "text", text: t });
const user = (...blocks) => ({ role: "user", content: blocks.map(b => (typeof b === "string" ? text(b) : b)) });
const assistant = (...blocks) => ({ role: "assistant", content: blocks.map(b => (typeof b === "string" ? text(b) : b)) });
const bodyOf = (body) => ({ requestBody: JSON.stringify(body) });
const charsOf = (body) => partCharsOf(bodyOf(body));
const partsOf = (pieces) => pieces.map(p => p.part);
const joined = (pieces) => pieces.map(p => p.text).join("");

function req({ messages = [user("hi")], usage = [2, 1000, 0], subagent = false, noUsage = false, promptId, tools = [{ name: "Read" }] } = {}) {
    clock += 1000;
    const headers = { "x-claude-code-session-id": SESSION };
    if (subagent) headers["x-claude-code-agent-id"] = "a43044fde4b2bc293";
    if (promptId) headers["x-claude-code-prompt-id"] = promptId;
    return {
        id: `r${nextId++}`, timestamp: new Date(clock).toISOString(), method: "POST", path: "/v1/messages?beta=true",
        model: "claude-sonnet-5-6", statusCode: 200, isStreaming: true, requestHeaders: headers, sseEvents: [],
        requestBody: JSON.stringify({ system: [text("You are an agent.")], tools, messages }),
        inputTokens: noUsage ? null : usage[0], cacheCreationInputTokens: noUsage ? null : usage[1],
        cacheReadInputTokens: noUsage ? null : usage[2], outputTokens: noUsage ? null : 5,
    };
}

const chartOf = (...requests) => contextSizeOf(listSessions(requests)[0]);

const INSTRUCTIONS = `<system-reminder>
Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.

Contents of C:\\Users\\me\\.claude\\CLAUDE.md (user's private global instructions for all projects):

Be brief.

Contents of C:\\code\\app\\CLAUDE.md (project instructions, checked into the codebase):

# Rules

A line that mentions <system-reminder> and </system-reminder> in the middle.
</system-reminder>`;
const GIT_STATUS = `<system-reminder>
As you answer the user's questions, you can use the following context:
# gitStatus
Current branch: main
</system-reminder>`;

// ---------- Recognising instruction files and notes ----------

test("a reminder with instruction files is CLAUDE.md, as a whole", () => {
    const pieces = classifyUserText(INSTRUCTIONS);
    assert.deepEqual(partsOf(pieces), ["claudemd"]);
    assert.equal(joined(pieces), INSTRUCTIONS);
});

test("a reminder with other context is a reminder, also when it mentions CLAUDE.md", () => {
    assert.deepEqual(partsOf(classifyUserText(GIT_STATUS)), ["reminders"]);
    assert.deepEqual(partsOf(classifyUserText("<system-reminder>\nAttribution (the user's own instructions, such as a CLAUDE.md, take precedence):\n- x\n</system-reminder>\n")), ["reminders", "history"]);
});

test("instruction files that share a reminder with other sections are split out of it", () => {
    const shared = `<system-reminder>
As you answer the user's questions, you can use the following context:
# claudeMd
Codebase and user instructions are shown below.

Contents of /code/CLAUDE.md (project instructions, checked into the codebase):

# My heading
Use tabs.
# currentDate
Today's date is 2026-12-23.

      IMPORTANT: this context may or may not be relevant to your tasks.
</system-reminder>`;
    const pieces = classifyUserText(shared);
    assert.deepEqual(partsOf(pieces), ["reminders", "claudemd", "reminders"]);
    assert.ok(pieces[1].text.startsWith("# claudeMd\n") && pieces[1].text.endsWith("Use tabs.\n"));
    assert.ok(pieces[2].text.startsWith("# currentDate\n"));
    assert.equal(joined(pieces), shared);
});

test("shared instructions without a section after them run to the closing sentence", () => {
    const pieces = classifyNote("<system-reminder>\nContext:\n# claudeMd\nUse tabs.\n\n      IMPORTANT: this context may or may not be relevant.\n</system-reminder>");
    assert.deepEqual(partsOf(pieces), ["reminders", "claudemd", "reminders"]);
    assert.ok(pieces[1].text.trimEnd().endsWith("Use tabs."));
});

test("an instruction file that is loaded later, from a subfolder or a rule, is CLAUDE.md", () => {
    for (const path of ["C:\\code\\sub\\CLAUDE.md", "/code/sub/CLAUDE.local.md", "/code/AGENTS.md", "C:\\code\\.claude\\rules\\tests.md"]) {
        assert.deepEqual(partsOf(classifyUserText(`<system-reminder>\nContents of ${path}:\n\nUse spaces.\n\n</system-reminder>`)), ["claudemd"], path);
    }
    assert.deepEqual(partsOf(classifyUserText("<system-reminder>\nContents of /code/notes.md:\n\nx\n</system-reminder>")), ["reminders"]);
});

test("a prompt in the same block as reminders is not a reminder", () => {
    const pieces = classifyUserText(`<system-reminder>Short note.</system-reminder><system-reminder>Another.</system-reminder>\nFix the bug.\n${GIT_STATUS}`);
    assert.deepEqual(partsOf(pieces), ["reminders", "reminders", "history", "reminders"]);
    assert.equal(pieces[2].text, "\nFix the bug.\n");
});

test("a prompt that mentions the tag, or never closes it, is not a reminder", () => {
    for (const t of ["What does <system-reminder>x</system-reminder> mean?", "<system-reminder>\nnever closed", "Contents of /code/CLAUDE.md:\n\npasted by the user", "hello"]) {
        assert.deepEqual(classifyUserText(t), [{ part: "history", text: t }], t);
    }
});

test("the body of a skill in use counts as skills", () => {
    assert.deepEqual(partsOf(classifyUserText("Base directory for this skill: /code/.claude/skills/demo\n\nDo it.\n\nARGUMENTS: hello")), ["reminders"]);
});

test("the user's own words inside a note are not a reminder", () => {
    assert.deepEqual(partsOf(classifyUserText("<system-reminder>\nThis conversation was compacted. What follows are the user's earlier messages.\nhi\n</system-reminder>")), ["history"]);
    assert.deepEqual(partsOf(classifyNote("The user sent a new message while you were working:\nstop")), ["history"]);
});

// ---------- Characters per part ----------

test("every part of a request is counted once", () => {
    const tools = [{ name: "Read", description: "Reads a file." }, { name: "mcp__x__y", input_schema: { type: "object" } }];
    const lists = "# Environment\nThe following skills are available for use with the Skill tool:\n- demo";
    const chars = charsOf({
        system: [text("abc"), text("defg")],
        tools,
        messages: [
            user(INSTRUCTIONS, GIT_STATUS, "Read a.txt"),
            { role: "system", content: lists },
            assistant({ type: "thinking", thinking: "hmm", signature: "x".repeat(500) }, "Sure.", { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.txt" } }),
            user({ type: "tool_result", tool_use_id: "t1", content: "file text" }),
        ],
    });
    assert.deepEqual(chars, {
        tools: JSON.stringify(tools).length,
        system: 7,
        claudemd: INSTRUCTIONS.length,
        reminders: GIT_STATUS.length + lists.length,
        history: 3 + 5 + "Read".length + JSON.stringify({ file_path: "a.txt" }).length + 9,
        prompt: "Read a.txt".length,
    });
});

test("system and message content can be plain strings, and tools can be missing", () => {
    assert.deepEqual(charsOf({ system: "abc", messages: [{ role: "user", content: "hello" }] }),
        { tools: 0, system: 3, claudemd: 0, reminders: 0, history: 0, prompt: 5 });
});

test("tool results and answers are history, whatever they quote", () => {
    const c = charsOf({ messages: [assistant(GIT_STATUS), user({ type: "tool_result", tool_use_id: "t", content: [text(INSTRUCTIONS)] })] });
    assert.equal(c.history, GIT_STATUS.length + INSTRUCTIONS.length);
    assert.equal(c.claudemd + c.reminders, 0);
});

test("an image counts as a fixed size, not as its encoded data", () => {
    const image = { type: "image", source: { type: "base64", data: "A".repeat(900000) } };
    assert.equal(charsOf({ messages: [user(image)] }).history, MEDIA_CHARS);
    assert.equal(charsOf({ messages: [user({ type: "tool_result", tool_use_id: "t", content: [image] })] }).history, MEDIA_CHARS);
});

test("a body that is missing or not JSON gives no split", () => {
    for (const r of [null, {}, { requestBody: null }, { requestBody: "{cut off" }, { requestBody: "null" }]) assert.equal(partCharsOf(r), null);
});

// ---------- The current prompt ----------

const promptAndHistory = (...messages) => { const c = charsOf({ messages }); return [c.prompt, c.history]; };
const call = (id) => assistant({ type: "tool_use", id, name: "Read", input: {} });
const result = (id, ...more) => user({ type: "tool_result", tool_use_id: id, content: "12345" }, ...more);
const CALL_CHARS = "Read{}".length;

test("the current prompt stays the same through the tool rounds, which are history", () => {
    const start = [user("old one"), assistant("ok"), user(GIT_STATUS, "Fix the bug.")];
    assert.deepEqual(promptAndHistory(...start), [12, 9]);
    const round1 = [...start, call("a"), result("a", GIT_STATUS)];
    assert.deepEqual(promptAndHistory(...round1), [12, 9 + CALL_CHARS + 5]);
    assert.deepEqual(promptAndHistory(...round1, call("b"), result("b")), [12, 9 + 2 * (CALL_CHARS + 5)]);
});

test("all typed blocks of the prompt count, a pasted text too", () => {
    const pasted = '<pasted_content id="1">\nlong text\n</pasted_content id="1">';
    assert.deepEqual(promptAndHistory(user(pasted, "Summarise it.")), [pasted.length + 13, 0]);
});

test("a local command or an interrupted prompt before the prompt is history", () => {
    const local = ["<local-command-caveat>Not a request.</local-command-caveat>", "<command-name>/model</command-name>", "<local-command-stdout>Set model</local-command-stdout>"];
    assert.deepEqual(promptAndHistory(user(...local, "hello")), [5, local.join("").length]);
    assert.deepEqual(promptAndHistory(user("first try", "[Request interrupted by user]", "hello")), [5, 9 + 29]);
});

test("a skill command is the current prompt, the body of the skill is not", () => {
    const command = "<command-message>demo</command-message>\n<command-name>/demo</command-name>\n<command-args>hello</command-args>";
    const c = charsOf({ messages: [user(command, "Base directory for this skill: /x\n\nDo it.")] });
    assert.deepEqual([c.prompt, c.history], [command.length, 0]);
    assert.ok(c.reminders > 0);
});

test("a notification does not replace the current prompt", () => {
    const n = "<task-notification><task-id>x</task-id></task-notification>";
    assert.deepEqual(promptAndHistory(user("hello"), assistant("ok"), user(n)), [5, 2 + n.length]);
});

test("the texts of a compaction are history, not a prompt", () => {
    const ask = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.";
    const summary = "This session is being continued from a previous conversation that ran out of context.";
    assert.deepEqual(promptAndHistory(user("hello"), assistant("ok"), user(ask)), [0, 7 + ask.length]);
    assert.deepEqual(promptAndHistory(user(summary)), [0, summary.length]);
    assert.deepEqual(promptAndHistory(user(summary, "go on")), [5, summary.length]);
});

// ---------- Splitting the total ----------

test("the parts are in stacking order and add up to the exact total", () => {
    const chars = { tools: 1, system: 1, claudemd: 1, reminders: 0, history: 3, prompt: 1 };
    for (const total of [0, 1, 5, 100, 44770, 59561]) {
        const parts = splitTokens(total, chars);
        assert.deepEqual(parts.map(p => p.key), ["tools", "system", "claudemd", "reminders", "history", "prompt"]);
        assert.equal(parts.reduce((n, p) => n + p.tokens, 0), total);
        assert.equal(parts[3].tokens, 0);
    }
    assert.deepEqual(PARTS.map(p => p.label), ["Tools + MCP", "System prompt", "CLAUDE.md", "Skills and reminders", "History", "Current prompt"]);
});

test("each part gets its share of the text", () => {
    const parts = splitTokens(1000, { tools: 500, system: 100, claudemd: 100, reminders: 100, history: 150, prompt: 50 });
    assert.deepEqual(parts.map(p => p.tokens), [500, 100, 100, 100, 150, 50]);
    assert.deepEqual(parts.map(p => p.percent), [50, 10, 10, 10, 15, 5]);
});

test("no text gives no split", () => {
    assert.equal(splitTokens(100, null), null);
    assert.equal(splitTokens(100, { tools: 0, system: 0, claudemd: 0, reminders: 0, history: 0, prompt: 0 }), null);
});

// ---------- The chart data ----------

test("one bar per main-thread request with usage, with the exact total", () => {
    const chart = chartOf(req({ usage: [2, 1000, 0] }), req({ subagent: true }), req({ noUsage: true }), req({ usage: [3, 40, 1000] }));
    assert.deepEqual(chart.bars.map(b => [b.number, b.total]), [[1, 1002], [4, 1043]]);
    assert.equal(chart.maxTotal, 1043);
    assert.equal(chart.subagentRequests, 1);
    for (const b of chart.bars) assert.equal(b.parts.reduce((n, p) => n + p.tokens, 0), b.total);
});

test("bars are grouped by prompt, also when the same text is sent again with a new prompt id", () => {
    const first = [user("same")];
    const chart = chartOf(
        req({ messages: first, promptId: "p1" }),
        req({ messages: [...first, assistant({ type: "tool_use", id: "t", name: "Read", input: {} }), user({ type: "tool_result", tool_use_id: "t", content: "x" })], promptId: "p1" }),
        req({ messages: [...first, assistant("ok"), user("same")], promptId: "p2" }),
    );
    assert.deepEqual(chart.bars.map(b => [b.promptNumber, b.promptStart]), [[1, true], [1, false], [2, true]]);
});

test("a new prompt is the current prompt first, and history in the next request", () => {
    const paste = "x".repeat(5000);
    const chart = chartOf(
        req({ messages: [user("hi"), assistant("ok"), user(paste)], usage: [0, 2000, 0] }),
        req({ messages: [user("hi"), assistant("ok"), user(paste), assistant("ok"), user("thanks")], usage: [0, 2010, 0] }),
    );
    const [first, second] = chart.bars.map(b => Object.fromEntries(b.parts.map(p => [p.key, p.tokens])));
    assert.ok(first.prompt > 1900 && first.history < 10, JSON.stringify(first));
    assert.ok(second.history > 1900 && second.prompt < 10, JSON.stringify(second));
});

test("a request whose body cannot be read keeps its exact total, without a split", () => {
    const broken = req();
    const chart = contextSizeOf({ requests: [{ ...broken, requestBody: "{cut" }] });
    assert.deepEqual([chart.bars[0].total, chart.bars[0].parts], [1002, null]);
});

test("no session gives an empty chart", () => {
    assert.deepEqual(contextSizeOf(undefined), { bars: [], maxTotal: 0, subagentRequests: 0 });
});

// ---------- Text and layout ----------

test("estimates are rounded and marked with ≈", () => {
    assert.deepEqual([0, 4, 123, 25349, 25351, 1000000].map(aboutText),
        ["0", "under 10", "≈ 120", "≈ 25,300", "≈ 25,400", "≈ 1,000,000"]);
});

test("few bars get wide slots, more bars get vertical totals, and many bars scroll", () => {
    const size = { labelWidth: 78, minSlot: 26, maxSlot: 130 };
    assert.deepEqual(layoutBars(5, 1000, size), { slot: 130, rotate: false, width: 1000 });
    assert.deepEqual(layoutBars(20, 1000, size), { slot: 50, rotate: true, width: 1000 });
    assert.deepEqual(layoutBars(100, 1000, size), { slot: 26, rotate: true, width: 2600 });
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
