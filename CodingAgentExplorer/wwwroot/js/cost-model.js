// Data model for the Cost page (wwwroot/cost/). Pure logic: no DOM and no SignalR, so it can be tested
// with Node (scripts/test-cost.mjs).
//
// listSessions(requests) finds the sessions in the buffer, with the same session rules as the Agent
// Timeline (isTimelineRequest), so both pages agree on which requests belong to a session.
// summarizeSession(session) gives the numbers for Panel 1, "Where did my tokens go?",
// and the chart data for Panel 2, "How did my main context grow?".
// Token numbers come from the shared token helper (tokens.js): exact tokens as the API reported them,
// and null for anything the API did not send.

import { attributeRequest, getHeader, sessionIdOf } from "./agents.js";
import { isTimelineRequest, promptOf, truncateAtWord } from "./timeline-model.js";
import { cachingEffect, measureCharsPerToken, requestTokens, usageDetailsOf } from "./tokens.js";

export const PROMPT_WORDS_LENGTH = 60;
export const TOP_PROMPTS = 10;

// ---------- Sessions ----------

// The sessions in the buffer, oldest first: id, first timestamp and their session message requests,
// in time order (then buffer order).
export function listSessions(all) {
    const byId = new Map();
    const list = Array.isArray(all) ? all : [];
    list.forEach((req, index) => {
        if (!isTimelineRequest(req)) return;
        const id = sessionIdOf(req);
        const t = timeOf(req.timestamp);
        let s = byId.get(id);
        if (!s) {
            s = { id, firstTimestamp: req.timestamp, firstTime: t, requests: [], order: [] };
            byId.set(id, s);
        }
        s.order.push({ req, index, t });
        if (t < s.firstTime) {
            s.firstTime = t;
            s.firstTimestamp = req.timestamp;
        }
    });
    const sessions = [...byId.values()].sort((a, b) => a.firstTime - b.firstTime);
    for (const s of sessions) {
        s.requests = s.order.sort(byTimeThenIndex).map(item => item.req);
        delete s.order;
    }
    return sessions;
}

function byTimeThenIndex(a, b) {
    if (a.t !== b.t) return a.t < b.t ? -1 : 1; // also handles two +Infinity values
    return a.index - b.index;
}

// Milliseconds since 1970, or +Infinity for a missing or bad timestamp (sorts last).
export function timeOf(ts) {
    const t = ts ? Date.parse(ts) : Number.NaN;
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

// ---------- Panel 1: where did my tokens go? ----------

// The numbers for Panel 1 of one session (requests in time order, as listSessions gives them).
//   requests, withoutUsage: how many requests, and how many had no usage (running or failed)
//   input, cacheWrite, cacheRead, totalInput, output: sums of what the API reported
//   thinking: { tokens, reportedIn } when at least one request reported thinking_tokens, else null
//   cacheWriteSplit: { m5, h1, reportedIn } when at least one request sent the cache_creation split, else null
//   cacheHitPercent: cacheRead / totalInput * 100, or null when totalInput is 0
//   prompts: every prompt, in order (see buildPrompts)
//   promptCount: the numbered prompts; topPrompts: the TOP_PROMPTS largest prompts (see topPromptsOf)
//   rows: one row per request with usage (see requestRowsOf); largestRowIndex: the index in rows of
//     the request with the largest total input (the first one on a tie), or -1
//   context: the Panel 2 chart data (see contextChartOf)
//   caching: what caching did (see cachingEffect in tokens.js)
//   ratios: the measured characters-per-token ratio per model (see tokens.js)
export function summarizeSession(session) {
    const requests = Array.isArray(session?.requests) ? session.requests : [];
    const sum = { input: 0, cacheWrite: 0, cacheRead: 0, totalInput: 0, output: 0 };
    let withoutUsage = 0;
    let thinkingTokens = 0;
    let thinkingReportedIn = 0;
    const split = { m5: 0, h1: 0, reportedIn: 0 };
    for (const req of requests) {
        const t = requestTokens(req);
        if (!t.hasUsage) { withoutUsage++; continue; }
        for (const key of Object.keys(sum)) sum[key] += t[key];
        const d = usageDetailsOf(req);
        if (d.thinkingTokens !== null) {
            thinkingTokens += d.thinkingTokens;
            thinkingReportedIn++;
        }
        if (d.cacheWrite5m !== null || d.cacheWrite1h !== null) {
            split.m5 += d.cacheWrite5m ?? 0;
            split.h1 += d.cacheWrite1h ?? 0;
            split.reportedIn++;
        }
    }
    const prompts = buildPrompts(requests);
    const rows = requestRowsOf(requests);
    return {
        requests: requests.length,
        withoutUsage,
        ...sum,
        thinking: thinkingReportedIn ? { tokens: thinkingTokens, reportedIn: thinkingReportedIn } : null,
        cacheWriteSplit: split.reportedIn ? split : null,
        cacheHitPercent: sum.totalInput > 0 ? (sum.cacheRead / sum.totalInput) * 100 : null,
        prompts,
        promptCount: prompts.filter(p => p.number !== null).length,
        topPrompts: topPromptsOf(prompts, rows),
        rows,
        largestRowIndex: largestRowIndex(rows),
        context: contextChartOf(requests, { rows, prompts }),
        caching: cachingEffect(requests),
        ratios: measureCharsPerToken(requests),
    };
}

function isMain(req) {
    return attributeRequest(req).thread === "main";
}

// The prompts (user turns) of a session. A prompt starts at a main-thread request whose last user
// message holds text (harness text is ignored, tool results alone do not start a prompt) that is a
// new prompt by its prompt id or, without one, by its text (see startsPrompt). Every request until
// the next prompt belongs to it, subagent requests included (they ran under it).
// Requests before the first prompt in the buffer go into a prompt with number null and text null.
// Each prompt: { number, text, firstRequestId, requestIds, tokens } with tokens = total input + output.
export function buildPrompts(requests) {
    const prompts = [];
    let current = null;
    let last = { text: null, promptId: null };
    let number = 0;
    for (const req of Array.isArray(requests) ? requests : []) {
        if (isMain(req)) {
            const text = promptOf(req).text;
            const promptId = promptIdOf(req);
            if (startsPrompt(req, text, promptId, last)) {
                last = { text, promptId };
                current = { number: ++number, text, firstRequestId: req.id, requestIds: [], tokens: 0 };
                prompts.push(current);
            }
        }
        if (!current) {
            current = { number: null, text: null, firstRequestId: req.id, requestIds: [], tokens: 0 };
            prompts.push(current);
        }
        current.requestIds.push(req.id);
        const t = requestTokens(req);
        current.tokens += t.totalInput + t.output;
    }
    return prompts;
}

// The id of the prompt a request serves, or null: Claude Code sends it only with
// CLAUDE_CODE_GATEWAY_HINT_HEADERS=1, and other clients may not send it at all.
function promptIdOf(req) {
    const raw = getHeader(req?.requestHeaders, "x-claude-code-prompt-id");
    return (typeof raw === "string" && raw.trim()) || null;
}

// True when a main-thread request starts a new prompt. last is the current prompt's { text, promptId }.
// The same id is the same prompt. Otherwise different text is a new prompt, and the same text is one
// only when it comes with a new id and has not been answered yet: a background notification can arrive
// as a system message, which leaves the previous prompt as the last user message.
function startsPrompt(req, text, promptId, last) {
    if (text === null || (promptId !== null && promptId === last.promptId)) return false;
    return text !== last.text || (promptId !== null && !isLastUserMessageAnswered(req));
}

// True when an assistant message follows the last user message. Only for a body promptOf found text in.
function isLastUserMessageAnswered(req) {
    const lastTurn = JSON.parse(req.requestBody).messages.findLast(m => m?.role === "user" || m?.role === "assistant");
    return lastTurn.role === "assistant";
}

// One row per request that reported usage, in session order:
//   { id, number (1-based position among all the session's requests), timestamp, model,
//     agent: "main" or "subagent", agentNumber (subagent #n in order of first request, null for main
//     and for a subagent without an id), input, cacheWrite, cacheRead, totalInput, output,
//     cacheWrite5m, cacheWrite1h (null when not reported) }
export function requestRowsOf(requests) {
    const rows = [];
    const agentNumbers = new Map();
    (Array.isArray(requests) ? requests : []).forEach((req, i) => {
        const a = attributeRequest(req);
        let agentNumber = null;
        if (a.thread === "subagent" && a.agentId) {
            if (!agentNumbers.has(a.agentId)) agentNumbers.set(a.agentId, agentNumbers.size + 1);
            agentNumber = agentNumbers.get(a.agentId);
        }
        const t = requestTokens(req);
        if (!t.hasUsage) return;
        const d = usageDetailsOf(req);
        rows.push({
            id: req.id,
            number: i + 1,
            timestamp: req.timestamp ?? null,
            model: req.model || null,
            agent: a.thread === "main" ? "main" : "subagent",
            agentNumber,
            input: t.input,
            cacheWrite: t.cacheWrite,
            cacheRead: t.cacheRead,
            totalInput: t.totalInput,
            output: t.output,
            cacheWrite5m: d.cacheWrite5m,
            cacheWrite1h: d.cacheWrite1h,
        });
    });
    return rows;
}

function largestRowIndex(rows) {
    let best = -1;
    rows.forEach((r, i) => {
        if (best < 0 || r.totalInput > rows[best].totalInput) best = i;
    });
    return best;
}

// The largest prompts by total tokens (total input + output of their requests, subagents included),
// most expensive first (earlier prompt first on a tie). Prompts without tokens are left out. Each:
//   { number (null for requests before the first prompt in the buffer), text (cut to its first words),
//     fullText, tokens, requestCount, largest: { tokens, requestId, model } or null }, where largest
//     is the prompt's largest single request.
export function topPromptsOf(prompts, rows, limit = TOP_PROMPTS) {
    const rowById = new Map((Array.isArray(rows) ? rows : []).map(r => [r.id, r]));
    return (Array.isArray(prompts) ? prompts : [])
        .filter(p => p.tokens > 0)
        .map((p, order) => ({ p, order }))
        .sort((a, b) => b.p.tokens - a.p.tokens || a.order - b.order)
        .slice(0, limit)
        .map(({ p }) => {
            let largest = null;
            for (const id of p.requestIds) {
                const r = rowById.get(id);
                if (r && (!largest || r.totalInput > largest.tokens)) largest = { tokens: r.totalInput, requestId: r.id, model: r.model };
            }
            return {
                number: p.number,
                text: p.text === null ? null : truncateAtWord(p.text, PROMPT_WORDS_LENGTH),
                fullText: p.text,
                tokens: p.tokens,
                requestCount: p.requestIds.length,
                largest,
            };
        });
}

// The three things that cost tokens, for the breakdown bar:
// what we send (total input), thinking (only when reported) and what we get back (output, without the
// reported thinking). Each part: { key, label, tokens, percent }; thinking tokens is null when the API
// did not report it (it is then inside "what we get back").
export function breakdownOf(summary) {
    const thinking = summary.thinking ? Math.min(summary.thinking.tokens, summary.output) : null;
    const back = summary.output - (thinking ?? 0);
    const total = summary.totalInput + summary.output;
    const pct = (n) => (total > 0 && n !== null ? (n / total) * 100 : null);
    return [
        { key: "send", label: "What we send", tokens: summary.totalInput, percent: pct(summary.totalInput) },
        { key: "thinking", label: "Thinking", tokens: thinking, percent: pct(thinking) },
        { key: "back", label: "What we get back", tokens: back, percent: pct(back) },
    ];
}

// ---------- Panel 2: how did my main context grow? ----------

// The first version shows main-thread requests only: subagents have their own cache, so their bars in
// the same row would look like resets that never happened.

// A cache reset: part of the cached prefix was lost. Each model has its own cache, so a request is
// compared with the previous main-thread request of the same model: it is a reset when it reads at
// least RESET_MIN_LOST tokens less than that request read plus wrote.
//   earlier: the main-thread rows before row, in order. The session's first request is never a reset.
//   A model used for the first time in the session (after the first request) is a reset with the cause
//   "model changed" when the request writes more than it reads. A switch back to a model whose cache is
//   still warm, and which reads it, is not a reset.
//   A missing model name is not evidence of a change: such a request (or a first use after one) is
//   compared with the previous main-thread request instead.
// Returns null, or { cause, label } with cause "model" or "unknown".
// Token counts drift by a few tokens between requests, so smaller drops are not counted as a reset.
export const RESET_MIN_LOST = 1000;
const RESET_MODEL = Object.freeze({ cause: "model", label: "Cache reset: model changed" });
const RESET_UNKNOWN = Object.freeze({ cause: "unknown", label: "Cache reset: cause unknown" });

export function cacheResetOf(earlier, row) {
    if (!row || !Array.isArray(earlier) || earlier.length === 0) return null;
    const last = earlier[earlier.length - 1];
    const lostFrom = (prev) => prev.cacheRead + prev.cacheWrite - row.cacheRead >= RESET_MIN_LOST;
    if (row.model === null) return lostFrom(last) ? { ...RESET_UNKNOWN } : null;
    const sameModel = earlier.findLast(r => r.model === row.model);
    if (sameModel) return lostFrom(sameModel) ? { ...RESET_UNKNOWN } : null;
    if (last.model === null) return lostFrom(last) ? { ...RESET_UNKNOWN } : null;
    return row.cacheWrite > row.cacheRead ? { ...RESET_MODEL } : null;
}

// The data for the Panel 2 chart, from a session's requests (in session order). rows and prompts can be
// passed in when already computed (requestRowsOf, buildPrompts).
//   bars: one per main-thread request with usage, in order: the request row (see requestRowsOf) plus
//     promptNumber (the prompt it belongs to, null before the first prompt in the buffer),
//     promptStart (true when it is the first bar of a numbered prompt) and reset (see cacheResetOf)
//   maxTotalInput: the largest total input of the bars (0 when there are none)
//   subagentRequests: how many of the session's requests were made by subagents (not shown)
export function contextChartOf(requests, { rows, prompts } = {}) {
    const list = Array.isArray(requests) ? requests : [];
    const allRows = rows ?? requestRowsOf(list);
    const promptOfId = new Map();
    for (const p of prompts ?? buildPrompts(list)) {
        for (const id of p.requestIds) promptOfId.set(id, p.number);
    }
    const bars = [];
    const earlier = [];
    let prevPrompt;
    for (const row of allRows) {
        if (row.agent !== "main") continue;
        const promptNumber = promptOfId.get(row.id) ?? null;
        bars.push({
            ...row,
            promptNumber,
            promptStart: promptNumber !== null && promptNumber !== prevPrompt,
            reset: cacheResetOf(earlier, row),
        });
        earlier.push(row);
        prevPrompt = promptNumber;
    }
    return {
        bars,
        maxTotalInput: bars.reduce((m, b) => Math.max(m, b.totalInput), 0),
        subagentRequests: list.filter(r => !isMain(r)).length,
    };
}

// Where the reset labels of the Panel 2 chart go, so they never overlap each other or another marker.
// They share one row (the prompt labels have their own row). markers: [{ x, label }] in x order, in
// chart units. Each label goes right of its marker (or left of it when that is the only room), between
// the previous label or marker and the next marker: the full label when it fits, else "reset", else
// no text (null). Labels stay between left and width. Text width is estimated as length * charWidth.
// Returns one entry per marker: null, or { text, anchor: "start" | "end", anchorX, from, to }.
export const RESET_GAP = 7;
export function placeResetLabels(markers, { width, charWidth, left = 0 }) {
    const list = Array.isArray(markers) ? markers : [];
    let end = -Infinity;
    return list.map((m, k) => {
        const minX = Math.max(end + RESET_GAP - 1, k > 0 ? list[k - 1].x + RESET_GAP : left);
        const maxX = k + 1 < list.length ? list[k + 1].x - RESET_GAP : width;
        for (const text of [m.label, "reset"]) {
            const w = text.length * charWidth;
            const r = { from: m.x + RESET_GAP, to: m.x + RESET_GAP + w };
            const l = { from: m.x - RESET_GAP - w, to: m.x - RESET_GAP };
            const fits = (s) => s.from >= minX && s.to <= maxX;
            const side = fits(r) ? "start" : fits(l) ? "end" : null;
            if (!side) continue;
            const span = side === "start" ? r : l;
            end = span.to;
            return { text, anchor: side, anchorX: side === "start" ? r.from : l.to, ...span };
        }
        return null;
    });
}

// ---------- What caching did, in words ----------

// The caching line for Panel 1, from cachingEffect (tokens.js): { headline }, or null.
// Only a percentage is shown: the token-equivalent number meant little to readers (2026-12-20).
export function describeCaching(caching) {
    if (!caching) return null;
    if (!caching.computable) {
        return { headline: `What caching saved cannot be computed: ${caching.unknownModels.join(", ")} is not known to this page.` };
    }
    const p = Math.abs(caching.savedPercent ?? 0);
    const pct = p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`;
    const headline = caching.saved >= 0
        ? `Caching saved about ${pct} compared with sending everything without a cache.`
        : `Caching cost about ${pct} more than sending everything without a cache.`;
    return { headline };
}
