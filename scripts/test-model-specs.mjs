// Tests for the shared model-specs helper (CodingAgentExplorer/wwwroot/js/model-specs.js).
// The input is shaped like the first page of GET /v1/models?limit=1000 as the server sends it
// ("ModelSpecs" over SignalR). No app, no network, no API key.
//
//   node scripts/test-model-specs.mjs
//
// Needs Node 22 or later.

import assert from "node:assert/strict";
import {
    findModelSpecs, maxInputTokensOf, modelListOf,
} from "../CodingAgentExplorer/wwwroot/js/model-specs.js";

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

const SPECS = {
    data: [
        { type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", max_input_tokens: 1000000, max_tokens: 128000 },
        { type: "model", id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5", max_input_tokens: 200000, max_tokens: 64000 },
        { type: "model", id: "claude-no-limit", display_name: "No limit field" },
    ],
    has_more: false,
};

console.log("model-specs.js");

test("modelListOf: nothing captured gives an empty list", () => {
    assert.deepEqual(modelListOf(null), []);
    assert.deepEqual(modelListOf(undefined), []);
    assert.deepEqual(modelListOf({}), []);
    assert.deepEqual(modelListOf({ data: "x" }), []);
});

test("modelListOf: skips entries without an id", () => {
    assert.equal(modelListOf({ data: [null, {}, { id: 5 }, { id: "a" }] }).length, 1);
    assert.equal(modelListOf(SPECS).length, 3);
});

test("findModelSpecs: exact id", () => {
    assert.equal(findModelSpecs(SPECS, "claude-opus-5-5").display_name, "Claude Opus 5.5");
});

test("findModelSpecs: case and spaces ignored", () => {
    assert.equal(findModelSpecs(SPECS, " Claude-Haiku-4-5 ").id, "claude-haiku-4-5");
});

test("findModelSpecs: trailing [..] tag ignored", () => {
    assert.equal(findModelSpecs(SPECS, "claude-opus-5-5[1m]").id, "claude-opus-5-5");
});

test("findModelSpecs: no prefix or family guessing", () => {
    assert.equal(findModelSpecs(SPECS, "claude-opus-5"), null);
    assert.equal(findModelSpecs(SPECS, "claude-opus-5-5-20261201"), null);
    assert.equal(findModelSpecs(SPECS, "opus"), null);
});

test("findModelSpecs: unknown model, empty name or no list gives null", () => {
    assert.equal(findModelSpecs(SPECS, "gpt-x"), null);
    assert.equal(findModelSpecs(SPECS, ""), null);
    assert.equal(findModelSpecs(SPECS, null), null);
    assert.equal(findModelSpecs(null, "claude-opus-5-5"), null);
});

test("maxInputTokensOf: the context window when the list has it", () => {
    assert.equal(maxInputTokensOf(SPECS, "claude-opus-5-5"), 1000000);
    assert.equal(maxInputTokensOf(SPECS, "claude-haiku-4-5"), 200000);
});

test("maxInputTokensOf: null when the model or the field is missing", () => {
    assert.equal(maxInputTokensOf(SPECS, "claude-no-limit"), null);
    assert.equal(maxInputTokensOf(SPECS, "unknown-model"), null);
    assert.equal(maxInputTokensOf(null, "claude-opus-5-5"), null);
    assert.equal(maxInputTokensOf({ data: [{ id: "m", max_input_tokens: "1000" }] }, "m"), null);
    assert.equal(maxInputTokensOf({ data: [{ id: "m", max_input_tokens: 0 }] }, "m"), null);
});

test("findModelSpecs: which trailing [..] tag is removed (pinned before the regex change)", () => {
    const ids = ["a", "x]y", "a[b]]", "abc", "a[b]c", "plain", "claude-opus-5-5 ", "q[r"];
    const specs = { data: ids.map(id => ({ type: "model", id })) };
    const found = (wanted) => findModelSpecs(specs, wanted)?.id ?? null;
    // The leftmost "[" with no "]" between it and the final "]" starts the tag.
    assert.equal(found("a[b[c]"), "a");
    assert.equal(found("x]y[z]"), "x]y");
    assert.equal(found("a[]"), "a");
    assert.equal(found("A[1M]"), "a");
    assert.equal(found("a[b][c]"), null); // "a[b]" is not in the list
    assert.equal(found("q[r[s]"), null);  // "q" is not in the list; "q[r" is not tried
    // No tag at the end: nothing removed, so no match unless the id itself is in the list.
    assert.equal(found("a]"), null);
    assert.equal(found("abc["), null);
    assert.equal(found("zz[b]c"), null);
    assert.equal(found("a[b]]"), "a[b]]");
    // A whole id in brackets leaves an empty name, which matches nothing.
    assert.equal(found("[]"), null);
    assert.equal(found("[x]"), null);
    // A space before the tag stays (the name is not trimmed again), and list ids are trimmed.
    assert.equal(found("claude-opus-5-5 [1m]"), null);
    assert.equal(found("plain [1m]"), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
