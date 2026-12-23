// Data model for the Context page (wwwroot/context/). Pure logic: no DOM and no SignalR, so it can be
// tested with Node (scripts/test-context.mjs).
//
// contextSizeOf(session) gives one bar per main-thread request. Which requests are bars and which prompt
// they belong to comes from contextChartOf in cost-model.js, so both pages agree. The total of a bar is
// exact (what the API reported). The API does not say what the tokens were spent on, so the parts are
// estimates: each part gets the share of the total that it has of the request's text, in characters.

import { contextChartOf } from "./cost-model.js";
import { stripHarness } from "./timeline-model.js";

// The parts of a request, in the order they are stacked (bottom to top).
export const PARTS = Object.freeze([
    { key: "tools", label: "Tools + MCP", hint: "built-in and MCP tool definitions" },
    { key: "system", label: "System prompt", hint: "the agent's own instructions" },
    { key: "claudemd", label: "CLAUDE.md", hint: "your instruction files" },
    { key: "reminders", label: "Skills and reminders", hint: "lists and notes the agent adds" },
    { key: "history", label: "History", hint: "earlier prompts, answers, and all tool calls and results" },
    { key: "prompt", label: "Current prompt", hint: "the text you typed for this prompt" },
].map(p => Object.freeze(p)));

// An image or a PDF is sent as encoded data, whose length says nothing about its tokens. It counts as
// this many characters instead (a rough stand-in for about 1,500 tokens).
export const MEDIA_CHARS = 5000;

// The chart data for one session (from listSessions in cost-model.js):
//   bars: { id, number, promptNumber, promptStart, model, total, parts }, where parts is null when the
//     request body cannot be read, else one { key, label, tokens, percent } per PARTS entry, in order,
//     and the tokens add up to total
//   maxTotal: the largest total (0 when there are no bars)
//   subagentRequests: how many of the session's requests were made by subagents (not shown)
export function contextSizeOf(session) {
    const requests = Array.isArray(session?.requests) ? session.requests : [];
    const chart = contextChartOf(requests);
    const byId = new Map(requests.map(r => [r.id, r]));
    return {
        bars: chart.bars.map(b => ({
            id: b.id,
            number: b.number,
            promptNumber: b.promptNumber,
            promptStart: b.promptStart,
            model: b.model,
            total: b.totalInput,
            parts: splitTokens(b.totalInput, partCharsOf(byId.get(b.id))),
        })),
        maxTotal: chart.maxTotalInput,
        subagentRequests: chart.subagentRequests,
    };
}

// Divides total between the parts by their characters. Whole numbers that add up to total: the tokens
// lost by rounding down go to the parts with the largest remainders. Null when there is nothing to go by.
export function splitTokens(total, chars) {
    const sum = chars ? PARTS.reduce((n, p) => n + chars[p.key], 0) : 0;
    if (!(sum > 0)) return null;
    const parts = PARTS.map(p => {
        const exact = (total * chars[p.key]) / sum;
        return { key: p.key, label: p.label, tokens: Math.floor(exact), percent: (chars[p.key] / sum) * 100, rest: exact % 1 };
    });
    let missing = total - parts.reduce((n, p) => n + p.tokens, 0);
    for (const p of [...parts].sort((a, b) => b.rest - a.rest)) {
        if (missing <= 0) break;
        p.tokens++;
        missing--;
    }
    return parts.map(({ rest, ...p }) => p);
}

// ---------- Characters per part ----------

const charsCache = new WeakMap(); // request object -> result; a changed request arrives as a new object

// How many characters of the request body belong to each part: { tools, system, claudemd, reminders,
// history, prompt }, or null when the body is missing or is not JSON.
export function partCharsOf(req) {
    if (!req || typeof req !== "object") return null;
    if (!charsCache.has(req)) charsCache.set(req, computePartChars(req.requestBody));
    return charsCache.get(req);
}

function computePartChars(requestBody) {
    let body;
    try { body = JSON.parse(requestBody); } catch { return null; }
    if (!body || typeof body !== "object") return null;
    const chars = { tools: 0, system: 0, claudemd: 0, reminders: 0, history: 0, prompt: 0 };
    if (Array.isArray(body.tools) && body.tools.length) chars.tools = jsonLength(body.tools);
    for (const block of blocksOf(body.system)) chars.system += textOf(block).length;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const message of messages) addMessage(chars, message);
    // The prompt was counted as history with the rest of the messages: move it to its own part.
    chars.prompt = currentPromptChars(messages);
    chars.history -= chars.prompt;
    return chars;
}

function addMessage(chars, message) {
    for (const block of blocksOf(message?.content)) {
        const text = textOf(block);
        if (!text) chars.history += otherBlockChars(block);
        else if (message.role === "assistant") chars.history += text.length;
        else addPieces(chars, message.role === "system" ? classifyNote(text) : classifyUserText(text));
    }
}

function addPieces(chars, pieces) {
    for (const p of pieces) chars[p.part] += p.text.length;
}

function blocksOf(content) {
    if (typeof content === "string") return [{ type: "text", text: content }];
    return Array.isArray(content) ? content : [];
}

function textOf(block) {
    if (typeof block === "string") return block;
    return block?.type === "text" && typeof block.text === "string" ? block.text : "";
}

function jsonLength(value) {
    return (JSON.stringify(value) ?? "").length;
}

// Blocks that are not plain text all belong to the history. Thinking that is sent back without its
// text has no characters to count.
function otherBlockChars(block) {
    switch (block?.type) {
        case "tool_use": return (block.name?.length ?? 0) + jsonLength(block.input);
        case "tool_result": return blocksOf(block.content).reduce((n, b) => n + (textOf(b).length || otherBlockChars(b)), 0);
        case "thinking": return block.thinking?.length ?? 0;
        case "redacted_thinking": return 0;
        case "image": return MEDIA_CHARS;
        case "document": return block.source?.type === "text" ? (block.source.data?.length ?? 0) : MEDIA_CHARS;
        case "text": case undefined: return 0;
        default: return jsonLength(block);
    }
}

// ---------- Recognising what the agent added to the messages ----------

// The API has no field for this: Claude Code sends instruction files, lists and notes as text in the
// messages, so they are recognised by their wording (checked with Claude Code 2.1.357). Text that is not
// recognised counts as history, or as the current prompt (see currentPromptChars).

const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";

// Splits a text block of a user message into pieces, { part, text }, in order. A reminder is only
// recognised where a line starts with its tag, so a prompt that mentions the tag is not split.
export function classifyUserText(text) {
    // The body of a skill, added when the skill is used.
    if (text.startsWith("Base directory for this skill:")) return [{ part: "reminders", text }];
    const pieces = [];
    let at = 0;
    while (at < text.length) {
        const start = lineStartIndexOf(text, REMINDER_OPEN, at);
        const end = start < 0 ? -1 : reminderEnd(text, start);
        if (end < 0) break;
        if (start > at) pieces.push({ part: "history", text: text.slice(at, start) });
        pieces.push(...classifyNote(text.slice(start, end)));
        at = end;
    }
    if (at < text.length) pieces.push({ part: "history", text: text.slice(at) });
    return pieces;
}

function lineStartIndexOf(text, tag, from) {
    let i = text.indexOf(tag, from);
    while (i > 0 && text[i - 1] !== "\n" && i !== from) i = text.indexOf(tag, i + 1);
    return i;
}

// Where the reminder that starts at start ends, or -1 when it is never closed. A reminder with its tags
// on their own lines ends at a closing tag on its own line, so an instruction file can mention the tag.
function reminderEnd(text, start) {
    const inside = start + REMINDER_OPEN.length;
    let close = -1;
    if (text[inside] === "\n") {
        close = text.indexOf(`\n${REMINDER_CLOSE}`, inside);
        if (close >= 0) close++;
    }
    if (close < 0) close = text.indexOf(REMINDER_CLOSE, inside);
    return close < 0 ? -1 : close + REMINDER_CLOSE.length;
}

// The user's own words, sent inside a note: after a compaction, and when a message is typed while the
// agent works.
const USER_WORDS = [
    "This conversation was compacted.",
    "The user sent a new message while you were working:",
];

// Instruction files start with this sentence, then "Contents of <path> (<kind>):" and the text per file.
const INSTRUCTIONS_INTRO = "Codebase and user instructions are shown below.";
// Older versions send them as one section among others in a shared note.
const INSTRUCTIONS_HEADING = "# claudeMd\n";
const NEXT_SECTIONS = ["\n# userEmail\n", "\n# currentDate\n", "\n# gitStatus\n", "\n      IMPORTANT: this context may or may not be relevant"];
// An instruction file in a subfolder, or a rule for some files, is sent when the agent reads a file there.
const NESTED_FILE = /^Contents of [^\n]*(?:CLAUDE(?:\.local)?\.md|AGENTS\.md|[\\/]rules[\\/][^\n]*\.md)\b[^\n]*:\n/;

// Splits one note (a system reminder, or a system message among the messages) into pieces.
export function classifyNote(text) {
    const bodyStart = text.startsWith(REMINDER_OPEN) ? REMINDER_OPEN.length : 0;
    const body = text.slice(bodyStart).trimStart();
    if (USER_WORDS.some(w => body.startsWith(w))) return [{ part: "history", text }];
    if (body.startsWith(INSTRUCTIONS_INTRO) || NESTED_FILE.test(body)) return [{ part: "claudemd", text }];

    const heading = lineStartIndexOf(text, INSTRUCTIONS_HEADING, bodyStart);
    if (heading < 0) return [{ part: "reminders", text }];
    const ends = NEXT_SECTIONS.map(s => text.indexOf(s, heading)).filter(i => i >= 0);
    const end = ends.length ? Math.min(...ends) + 1 : text.length;
    return [
        { part: "reminders", text: text.slice(0, heading) },
        { part: "claudemd", text: text.slice(heading, end) },
        { part: "reminders", text: text.slice(end) },
    ].filter(p => p.text);
}

// ---------- The current prompt ----------

// Written by the agent in the user's place: the request for a summary when a conversation is compacted,
// and the summary itself.
const AGENT_WRITTEN = [
    "CRITICAL: Respond with TEXT ONLY.",
    "This session is being continued from a previous conversation",
];
// What came before one of these in the same message was not the current prompt: the output of a local
// command (such as /model or !dir), or an interrupted prompt.
const ENDS_EARLIER_TEXT = /^\s*(?:<local-command-std(?:out|err)>|<bash-std(?:out|err)>|\[Request interrupted by user)/;

// The characters the user typed for the prompt that a request belongs to: the last user message with
// typed text. The requests that follow with tool results still carry that message, so they give the same
// number. 0 when the last text was written by the agent in the user's place.
function currentPromptChars(messages) {
    for (const message of [...messages].reverse()) {
        if (message?.role !== "user") continue;
        const { chars, agentWritten } = typedCharsOf(message);
        if (chars > 0 || agentWritten) return chars;
    }
    return 0;
}

function typedCharsOf(message) {
    let chars = 0;
    let agentWritten = false;
    const pieces = blocksOf(message.content).flatMap(block => classifyUserText(textOf(block)));
    for (const { part, text } of pieces) {
        if (part !== "history") continue;
        if (AGENT_WRITTEN.some(w => text.trimStart().startsWith(w))) {
            agentWritten = true;
            chars = 0;
        } else if (ENDS_EARLIER_TEXT.test(text)) chars = 0;
        else if (stripHarness(text)) chars += text.length;
    }
    return { chars, agentWritten };
}

// ---------- Numbers as text ----------

// An estimate as text: "≈ 25,300", rounded to hundreds (tens below 1,000).
export function aboutText(tokens) {
    if (tokens <= 0) return "0";
    if (tokens < 10) return "under 10";
    const step = tokens < 1000 ? 10 : 100;
    return `≈ ${(Math.round(tokens / step) * step).toLocaleString("en-US")}`;
}

// ---------- Layout ----------

// How the bars and the totals above them fit in the given width (all in pixels):
//   { slot, rotate, width }: slot is the width per bar, rotate says that the totals are written
//   vertically, and width is the width of all bars. It is larger than the available width when there are
//   many bars: the chart then scrolls sideways, so that every bar keeps a readable total.
export function layoutBars(count, available, { labelWidth, minSlot, maxSlot }) {
    if (count <= 0) return { slot: maxSlot, rotate: false, width: available };
    const slot = Math.max(minSlot, Math.min(maxSlot, available / count));
    return { slot, rotate: slot < labelWidth, width: Math.max(available, slot * count) };
}
