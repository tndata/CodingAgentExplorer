// Tests for the Token lab page's data model (CodingAgentExplorer/wwwroot/js/token-lab-model.js).
// The input is shaped like the stored GET /v1/models response and like the events the server streams back.
// No app, no network, no API key.
//
//   node scripts/test-token-lab.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
    blockedReason, buildCountTable, buildEffortRows, charCount, costText, DEFAULT_PROMPT, effortModelsOf,
    MAX_OUTPUT_TOKENS, MAX_TEXT_LENGTH, SAMPLES, setupOf, stopNote, thinkingNote,
} from "../CodingAgentExplorer/wwwroot/js/token-lab-model.js";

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
const allLevels = { supported: true, high: yes, low: yes, max: yes, medium: yes, xhigh: yes };

function model(id, line, created, { effort = allLevels, adaptive = true, max_tokens = 128000 } = {}) {
    return {
        id, line, display_name: `Name of ${id}`, created_at: created, max_tokens,
        capabilities: { effort, thinking: { supported: true, types: { adaptive: { supported: adaptive } } } },
    };
}

const SPECS = {
    data: [
        model("haiku-1", "haiku", "2026-03-01T00:00:00Z"),
        model("haiku-0", "haiku", "2025-10-01T00:00:00Z", { effort: { supported: false } }),
        model("opus-1", "opus", "2026-01-01T00:00:00Z", { effort: { supported: true, low: yes, high: yes, xhigh: null }, adaptive: false, max_tokens: 8000 }),
        model("sonnet-1", "sonnet", "2026-01-01T00:00:00Z", { effort: { supported: false } }),
        model("opus-2", "opus", "2026-05-01T00:00:00Z"),
        model("sonnet-2", "sonnet", "2026-04-01T00:00:00Z"),
        model("fable-1", "fable", "2026-02-01T00:00:00Z"),
    ],
};

const row = (id, tokens, error = null) => [id, { kind: "row", model: id, tokens, error }];
const done = (level, extra) => [level, { kind: "done", level, error: null, outputTokens: 500, thinkingTokens: 200, durationMs: 2000, stopReason: "end_turn", text: "Hi", ...extra }];

test("the limits are the same as in TokenLab.cs", () => {
    const cs = readFileSync(new URL("../CodingAgentExplorer/Services/TokenLab.cs", import.meta.url), "utf8");
    const constant = (name) => Number(new RegExp(`const int ${name} = ([\\d_]+);`).exec(cs)[1].replaceAll("_", ""));
    assert.equal(constant("MaxOutputTokens"), MAX_OUTPUT_TOKENS);
    assert.equal(constant("MaxTextLength"), MAX_TEXT_LENGTH);
});

test("charCount counts characters, not UTF-16 units", () => {
    assert.equal(charCount("abc\n"), 4);
    assert.equal(charCount("\u00e5\u00e4\u00f6"), 3);
    assert.equal(charCount("\u{1F600}"), 1);
    assert.equal(charCount(""), 0);
});

test("a button says why it is disabled, the most basic reason first", () => {
    const ready = { credentialHeld: true, modelCount: 5, text: "hello" };
    assert.equal(blockedReason(ready), null);
    assert.equal(blockedReason({ ...ready, credentialHeld: null }), "Connecting...");
    assert.match(blockedReason({ ...ready, credentialHeld: false, modelCount: 0, text: "" }), /top of the page/);
    assert.match(blockedReason({ ...ready, modelCount: 0 }), /top of the page/);
    assert.match(blockedReason({ ...ready, busy: true }), /Running/);
    assert.match(blockedReason({ ...ready, text: " \n" }), /paste a text/);
    assert.match(blockedReason({ ...ready, text: "x".repeat(MAX_TEXT_LENGTH + 1) }), /200,000/);
});

test("the setup steps: a warning without a credential, then only the model list, then nothing", () => {
    assert.equal(setupOf({ credentialHeld: null }), null);
    const warning = setupOf({ credentialHeld: false, modelCount: 0 });
    assert.equal(warning.step, "credential");
    assert.match(warning.text, /API key/);
    assert.deepEqual(warning.ways, []);
    const load = setupOf({ credentialHeld: true, modelCount: 0 });
    assert.deepEqual([load.step, load.ways], ["models", []]);
    assert.equal(setupOf({ credentialHeld: true, modelCount: 5 }), null);
});

test("the samples are about 1,000 characters each and close in length", () => {
    assert.deepEqual(SAMPLES.map(s => s.label), ["English", "C# code", "Swedish"]);
    const lengths = SAMPLES.map(s => charCount(s.text));
    assert.ok(lengths.every(n => n >= 950 && n <= 1050), lengths.join(", "));
    assert.ok(Math.max(...lengths) - Math.min(...lengths) <= 20, lengths.join(", "));
    assert.ok(SAMPLES.every(s => !s.text.includes("\u2014") && !s.text.includes("\r")));
});

test("the start prompt is the agreed one", () => {
    assert.equal(DEFAULT_PROMPT, "How many integers from 1 to 2027 are divisible by 3 or 5, but not by 7? Explain briefly, in plain text without Markdown or LaTeX.");
});

test("the count table has every model, in the order of the Models page", () => {
    const table = buildCountTable(SPECS, new Map(), 100, true);
    assert.deepEqual(table.map(r => r.id), ["fable-1", "opus-2", "opus-1", "sonnet-2", "sonnet-1", "haiku-1", "haiku-0"]);
    assert.ok(table.every(r => r.state === "waiting"));
    assert.ok(buildCountTable(SPECS, new Map(), 100, false).every(r => r.state === "not counted"));
});

test("characters per token and the difference from the lowest", () => {
    const table = buildCountTable(SPECS, new Map([row("fable-1", 1310), row("opus-1", 1000), row("haiku-1", 1000)]), 4000, false);
    const of = (id) => table.find(r => r.id === id);
    assert.equal(of("fable-1").charsPerToken, "3.05");
    assert.equal(of("fable-1").difference, "+310 (+31%)");
    assert.equal(of("opus-1").charsPerToken, "4.00");
    assert.equal(of("opus-1").difference, "lowest");
    assert.equal(of("haiku-1").difference, "lowest");
});

test("a failed model keeps its error and does not count as the lowest", () => {
    const table = buildCountTable(SPECS, new Map([row("fable-1", 20), row("opus-2", null, "HTTP 404")]), 60, false);
    assert.deepEqual([table[1].state, table[1].error, table[1].tokens], ["failed", "HTTP 404", null]);
    assert.equal(table[0].difference, "lowest");
});

test("zero tokens gives no ratio instead of infinity", () => {
    assert.equal(buildCountTable(SPECS, new Map([row("fable-1", 0)]), 1, false)[0].charsPerToken, null);
});

test("only Sonnet, Opus and Haiku models with effort levels can be chosen, newest Sonnet first", () => {
    const models = effortModelsOf(SPECS);
    assert.deepEqual(models.map(m => m.id), ["sonnet-2", "opus-2", "opus-1", "haiku-1"]);
    assert.deepEqual(models[0].levels, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(models[2].levels, ["low", "high"]);
    assert.deepEqual(effortModelsOf(null), []);
});

test("the cost text shows the number of requests and the limit", () => {
    const [sonnet, , oldOpus] = effortModelsOf(SPECS);
    assert.equal(costText(sonnet), "This costs real money: 5 requests. Each is hardcoded to stop at 32,000 output tokens (max_tokens).");
    assert.match(costText(oldOpus), /2 requests\. Each is hardcoded to stop at 8,000/);
    assert.equal(costText(null), "");
    assert.equal(thinkingNote(sonnet), "");
    assert.match(thinkingNote(oldOpus), /without thinking/);
});

test("effort rows split the output into thinking and answer, with bars from zero", () => {
    const rows = buildEffortRows(["low", "high"], new Map([
        done("low"), done("high", { outputTokens: 1000, thinkingTokens: 900, durationMs: 8000 }),
    ]), false);
    assert.deepEqual([rows[0].thinking, rows[0].answer, rows[0].seconds], [200, 300, "2.0"]);
    assert.deepEqual([rows[0].thinkingShare, rows[0].answerShare, rows[0].timeShare], [20, 30, 25]);
    assert.deepEqual([rows[1].thinkingShare, rows[1].answerShare, rows[1].timeShare], [90, 10, 100]);
});

test("without a thinking count the whole output is shown and thinking stays unknown", () => {
    const [r] = buildEffortRows(["low"], new Map([done("low", { thinkingTokens: null })]), false);
    assert.deepEqual([r.thinking, r.answer, r.output, r.answerShare], [null, null, 500, 100]);
});

test("zero thinking is zero, not unknown", () => {
    const [r] = buildEffortRows(["low"], new Map([done("low", { thinkingTokens: 0 })]), false);
    assert.deepEqual([r.thinking, r.answer], [0, 500]);
});

test("waiting, running, stopped, not run and failed levels", () => {
    const levels = ["low", "medium", "high"];
    const running = new Map([["low", { state: "running" }]]);
    assert.deepEqual(buildEffortRows(levels, running, true).map(r => r.state), ["running", "waiting", "waiting"]);
    const stopped = new Map([done("low", { error: "HTTP 400", outputTokens: null, text: "" }), ["medium", { state: "stopped" }]]);
    const rows = buildEffortRows(levels, stopped, false);
    assert.deepEqual(rows.map(r => r.state), ["failed", "stopped", "not run"]);
    assert.equal(rows[0].error, "HTTP 400");
});

test("a run that hit the limit says so", () => {
    assert.match(stopNote("max_tokens"), /output limit/);
    assert.match(stopNote("refusal"), /declined/);
    assert.equal(stopNote("end_turn"), null);
    assert.equal(stopNote(null), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
