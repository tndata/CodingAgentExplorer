// Shared token helper: the token numbers of one captured request, the extra usage details from the
// raw response, the measured characters-per-token ratio, and what caching did to a session in units
// of full-price input tokens (the one place with price multipliers). Pure logic: no DOM and no SignalR, so it
// can be tested with Node (scripts/test-cost.mjs). Used by the Cost page; meant to be used by the other
// views too, so all pages count tokens the same way.
//
// Facts from the Anthropic Messages API (usage object):
//   - input_tokens counts only the input after the last cache breakpoint (the uncached part);
//   - total input = input_tokens + cache_read_input_tokens + cache_creation_input_tokens;
//   - thinking is billed inside output_tokens; output_tokens_details.thinking_tokens, when the API
//     sends it, gives the thinking share (when streaming, in the final message_delta);
//   - cache_creation.ephemeral_5m_input_tokens / ephemeral_1h_input_tokens, when sent, split the cache
//     write by cache lifetime.
// Nothing here is guessed: a field the API did not send is null. The one assumption (a cache write
// without the 5 min / 1 h split counts at the 5-minute price) is counted and shown on the page.

import { attributeRequest } from "./agents.js";

// Below this many measured request pairs, the ratio is not used and sizes are shown in characters.
// A starting guess, to be set from live sessions.
export const MIN_RATIO_PAIRS = 3;

const detailsCache = new WeakMap();
const charsCache = new WeakMap();
const shapeCache = new WeakMap();

function numOrNull(n) {
    return typeof n === "number" && Number.isFinite(n) ? n : null;
}

// The token numbers the server parsed from the response. hasUsage is false when the response carried
// no usage at all (still running, failed, or not a message call); the numbers are then 0.
export function requestTokens(req) {
    const input = numOrNull(req?.inputTokens);
    const cacheWrite = numOrNull(req?.cacheCreationInputTokens);
    const cacheRead = numOrNull(req?.cacheReadInputTokens);
    const output = numOrNull(req?.outputTokens);
    const hasUsage = input !== null || cacheWrite !== null || cacheRead !== null || output !== null;
    return {
        hasUsage,
        input: input ?? 0,
        cacheWrite: cacheWrite ?? 0,
        cacheRead: cacheRead ?? 0,
        totalInput: totalInput(input, cacheRead, cacheWrite),
        output: output ?? 0,
    };
}

// Total input = uncached input + cache read + cache write. Missing parts count as 0.
export function totalInput(input, cacheRead, cacheWrite) {
    return (numOrNull(input) ?? 0) + (numOrNull(cacheRead) ?? 0) + (numOrNull(cacheWrite) ?? 0);
}

// Usage details that the server does not parse, read from the raw response (the plain JSON body, or the
// message_start and message_delta SSE events; the last one that has a field wins):
//   { thinkingTokens, cacheWrite5m, cacheWrite1h }, each a number or null when the API did not send it.
export function usageDetailsOf(req) {
    const cacheable = req && typeof req === "object";
    if (cacheable && detailsCache.has(req)) return detailsCache.get(req);
    const details = { thinkingTokens: null, cacheWrite5m: null, cacheWrite1h: null };
    for (const usage of usageObjects(req)) applyUsage(details, usage);
    if (cacheable) detailsCache.set(req, details);
    return details;
}

function applyUsage(details, usage) {
    if (!usage || typeof usage !== "object") return;
    const thinking = numOrNull(usage.output_tokens_details?.thinking_tokens);
    if (thinking !== null) details.thinkingTokens = thinking;
    const creation = usage.cache_creation;
    if (creation && typeof creation === "object") {
        const m5 = numOrNull(creation.ephemeral_5m_input_tokens);
        const h1 = numOrNull(creation.ephemeral_1h_input_tokens);
        if (m5 !== null) details.cacheWrite5m = m5;
        if (h1 !== null) details.cacheWrite1h = h1;
    }
}

// The usage objects of a response in order: from the JSON body, or from each SSE event
// (message_start carries message.usage, message_delta carries usage).
function usageObjects(req) {
    const list = [];
    if (Array.isArray(req?.sseEvents) && req.sseEvents.length) {
        for (const evt of req.sseEvents) {
            const data = typeof evt?.data === "string" && evt.data.includes("usage") ? parseJson(evt.data) : null;
            if (!data) continue;
            if (data.type === "message_start") list.push(data.message?.usage);
            else if (data.type === "message_delta") list.push(data.usage);
        }
        return list;
    }
    const body = typeof req?.responseBody === "string" && req.responseBody.includes("usage") ? parseJson(req.responseBody) : null;
    if (body) list.push(body.usage);
    return list;
}

function parseJson(text) {
    try {
        const v = JSON.parse(text);
        return v && typeof v === "object" ? v : null;
    } catch {
        return null;
    }
}

// ---------- Characters ----------

// The characters of the message content in a request body: text, thinking text, tool_use input values
// (the string, number and boolean values only, not the JSON around them) and tool_result text.
// Images, documents and other base64 content, the system prompt and the tool schemas are left out.
// Returns null when the body has no messages array.
export function messageCharsOf(req) {
    const info = messagesInfoOf(req);
    return info ? info.chars.reduce((n, c) => n + c, 0) : null;
}

// Per message of a request body: its characters, a fingerprint (to see whether a later request kept it
// unchanged) and whether it holds content whose size in characters cannot be counted. Cached per request.
function messagesInfoOf(req) {
    const cacheable = req && typeof req === "object";
    if (cacheable && charsCache.has(req)) return charsCache.get(req);
    const parsed = typeof req?.requestBody === "string" ? parseJson(req.requestBody) : null;
    let info = null;
    if (parsed && Array.isArray(parsed.messages)) {
        info = { chars: [], prints: [], hidden: [] };
        for (const m of parsed.messages) {
            const flags = { hidden: false };
            info.chars.push(contentChars(m?.content, flags));
            info.prints.push(fingerprint(m));
            info.hidden.push(flags.hidden);
        }
    }
    if (cacheable) charsCache.set(req, info);
    return info;
}

// flags.hidden is set when a block has content that uses tokens but has no characters to count.
function contentChars(content, flags) {
    if (typeof content === "string") return content.length;
    if (!Array.isArray(content)) return 0;
    let n = 0;
    for (const block of content) n += blockChars(block, flags);
    return n;
}

function blockChars(block, flags) {
    if (typeof block === "string") return block.length;
    if (!block || typeof block !== "object") return 0;
    switch (block.type) {
        case "text": return typeof block.text === "string" ? block.text.length : 0;
        case "thinking":
            // Thinking sent back without its text (display omitted) still uses tokens.
            if (typeof block.thinking !== "string" || block.thinking.length === 0) {
                if (flags) flags.hidden = true;
                return 0;
            }
            return block.thinking.length;
        case "tool_use": return valueChars(block.input);
        case "tool_result": return contentChars(block.content, flags);
        default:
            // image, document, redacted_thinking, server tool results and other blocks without plain text
            if (flags) flags.hidden = true;
            return 0;
    }
}

// The characters of the leaf values in a JSON value (keys, quotes, braces and commas left out).
function valueChars(value) {
    if (typeof value === "string") return value.length;
    if (typeof value === "number" || typeof value === "boolean") return String(value).length;
    if (Array.isArray(value)) return value.reduce((n, v) => n + valueChars(v), 0);
    if (value && typeof value === "object") return Object.values(value).reduce((n, v) => n + valueChars(v), 0);
    return 0;
}

// A 32-bit FNV-1a hash of a message without its cache_control markers (Claude Code moves them from
// request to request, which does not change the content).
function fingerprint(message) {
    const text = JSON.stringify(message, (key, value) => (key === "cache_control" ? undefined : value)) ?? "";
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

// A short fingerprint of the request parts outside the messages (model, system prompt, tools), so a
// pair where any of them changed is not used for the ratio.
function shapeOf(req) {
    const cacheable = req && typeof req === "object";
    if (cacheable && shapeCache.has(req)) return shapeCache.get(req);
    const parsed = typeof req?.requestBody === "string" ? parseJson(req.requestBody) : null;
    const shape = parsed
        ? `${parsed.model ?? req.model ?? ""}|${JSON.stringify(parsed.system ?? null).length}|${JSON.stringify(parsed.tools ?? null).length}`
        : null;
    if (cacheable) shapeCache.set(req, shape);
    return shape;
}

// ---------- The measured characters-per-token ratio ----------

// Below this many characters added, a pair is not used: the fixed tokens of a tool call (ids, names,
// message framing) would be too large a share of it.
export const MIN_PAIR_CHARS = 1000;

// Measures characters per token from consecutive requests of the same agent, with the same model,
// system prompt and tools. A pair is used only when
//   - the later request kept every earlier message unchanged and only added messages (append-only),
//   - the added messages hold only countable text (no images, documents, hidden or redacted thinking),
//   - at least minChars characters were added and the total input grew.
// The ratio pools the usable pairs: (all characters added) / (all tokens added).
// requests: the requests of one session in time order. Returns a Map from model to
//   { ratio, pairs, min, max, chars, tokens }, where min and max are the single-pair ratios, and ratio
//   is null when there are fewer than minPairs pairs (then sizes are shown in characters).
export function measureCharsPerToken(requests, { minPairs = MIN_RATIO_PAIRS, minChars = MIN_PAIR_CHARS } = {}) {
    const byModel = new Map();
    const lastByAgent = new Map();
    for (const req of Array.isArray(requests) ? requests : []) {
        const tokens = requestTokens(req);
        const info = messagesInfoOf(req);
        if (!tokens.hasUsage || !info) continue;
        const agent = agentKey(req);
        const prev = lastByAgent.get(agent);
        lastByAgent.set(agent, { req, tokens, info });
        if (!prev || shapeOf(prev.req) !== shapeOf(req)) continue;
        const sample = pairSample(prev, { tokens, info }, minChars);
        if (!sample) continue;
        const model = req.model || "unknown";
        if (!byModel.has(model)) byModel.set(model, []);
        byModel.get(model).push(sample);
    }
    const result = new Map();
    for (const [model, samples] of byModel) {
        const chars = samples.reduce((n, s) => n + s.chars, 0);
        const tokens = samples.reduce((n, s) => n + s.tokens, 0);
        const ratios = samples.map(s => s.chars / s.tokens).sort((a, b) => a - b);
        result.set(model, {
            ratio: samples.length >= minPairs ? chars / tokens : null,
            pairs: samples.length,
            min: ratios[0],
            max: ratios.at(-1),
            chars,
            tokens,
        });
    }
    return result;
}

// { chars, tokens } for a usable pair, or null.
function pairSample(prev, cur, minChars) {
    const a = prev.info;
    const b = cur.info;
    if (b.prints.length <= a.prints.length) return null;
    for (let i = 0; i < a.prints.length; i++) {
        if (a.prints[i] !== b.prints[i]) return null;
    }
    let chars = 0;
    for (let i = a.prints.length; i < b.prints.length; i++) {
        if (b.hidden[i]) return null;
        chars += b.chars[i];
    }
    const tokens = cur.tokens.totalInput - prev.tokens.totalInput;
    if (tokens <= 0 || chars < minChars) return null;
    return { chars, tokens };
}

function agentKey(req) {
    const a = attributeRequest(req);
    if (a.thread === "main") return "main";
    return a.agentId ? `agent:${a.agentId}` : "unknown";
}

// A size in characters as an estimate: { value, unit: "tokens" } with the ratio, else
// { value, unit: "characters" } (always an estimate when in tokens; mark it with "≈").
export function estimateSize(chars, ratio) {
    if (typeof ratio === "number" && ratio > 0) return { value: Math.round(chars / ratio), unit: "tokens" };
    return { value: chars, unit: "characters" };
}

// ---------- What caching did, in units of full-price input tokens ----------

// Price multipliers relative to a model's base (uncached) input price.
// Source: Anthropic pricing page, https://platform.claude.com/docs/en/about-claude/pricing (checked
// 2026-12-25). Prices change over time: update this table and its date when they do.
//   - cache write: 1.25x for the 5-minute cache, 2x for the 1-hour cache (all models);
//   - cache read: per model, below;
//   - output: 5x the base input price (the same ratio for every model listed on that page).
export const PRICES_CHECKED = "2026-12-25";
export const CACHE_WRITE_5M = 1.25;
export const CACHE_WRITE_1H = 2;
export const OUTPUT_MULTIPLIER = 5;

// Cache read multiplier per model id (without date suffix or "[...]" tag). A model that is not listed
// gives null: the effect is then not computed.
const CACHE_READ_MULTIPLIER = new Map([
    ...["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-sonnet-5-5"].map(id => [id, 0.05]),
    ...["claude-fable-5-2", "claude-mythos-5-2", "claude-fable-5-1", "claude-mythos-5-1"].map(id => [id, 0.025]),
    ...[
        "claude-fable-5", "claude-mythos-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7",
        "claude-opus-4-6", "claude-opus-4-5", "claude-opus-4-1", "claude-opus-4", "claude-sonnet-5",
        "claude-sonnet-4-6", "claude-sonnet-4-5", "claude-sonnet-4", "claude-haiku-5-5", "claude-haiku-4-5",
    ].map(id => [id, 0.1]),
]);

// The cache read multiplier for a model name as sent in a request, or null when the model is not in
// the table. Ignores case, a trailing "[...]" tag (such as "[1m]") and a trailing date ("-20251001").
export function cacheReadMultiplierOf(model) {
    if (typeof model !== "string") return null;
    let id = model.trim().toLowerCase();
    const tag = id.lastIndexOf("[");
    if (tag > 0 && id.endsWith("]")) id = id.slice(0, tag);
    const dash = id.lastIndexOf("-");
    const tail = id.slice(dash + 1);
    if (dash > 0 && tail.length === 8 && [...tail].every(c => c >= "0" && c <= "9")) id = id.slice(0, dash);
    return CACHE_READ_MULTIPLIER.get(id) ?? null;
}

// What one request costs, in units of full-price input tokens (the price of normal uncached input of
// the request's model). This is the page's "You pay for" number:
//   pay          = uncached + cache write 5 min x 1.25 + cache write 1 h x 2 + cache read x (per model) + output x 5
//   withoutCache = all input x 1 + output x 5
// Thinking is already part of the output. A cache write whose 5 min / 1 h split was not reported is
// counted at the 5-minute price (assumedLifetime is then true).
// Returns { pay, withoutCache, parts: { uncached, cacheWrite, cacheRead, output }, assumedLifetime },
// or null when the request reported no usage or its model is not in the table.
export function requestCost(req) {
    const t = requestTokens(req);
    const readMultiplier = t.hasUsage ? cacheReadMultiplierOf(req.model) : null;
    if (readMultiplier === null) return null;
    const d = usageDetailsOf(req);
    const m5 = d.cacheWrite5m ?? 0;
    const h1 = d.cacheWrite1h ?? 0;
    const unsplit = Math.max(0, t.cacheWrite - m5 - h1);
    const parts = {
        uncached: t.input,
        cacheWrite: (m5 + unsplit) * CACHE_WRITE_5M + h1 * CACHE_WRITE_1H,
        cacheRead: t.cacheRead * readMultiplier,
        output: t.output * OUTPUT_MULTIPLIER,
    };
    return {
        pay: parts.uncached + parts.cacheWrite + parts.cacheRead + parts.output,
        withoutCache: t.totalInput + t.output * OUTPUT_MULTIPLIER,
        parts,
        assumedLifetime: unsplit > 0,
    };
}

// Compares a session with the same requests without a cache (see requestCost):
//   saved = without - with; savedPercent = saved / without x 100.
// assumedLifetime counts the requests with an unreported cache lifetime split.
// requests: the session's requests. Returns
//   { computable: true, withCache, withoutCache, saved, savedPercent, parts: { uncached, cacheWrite,
//     cacheRead, output } (units with caching), assumedLifetime, counted }
//   or { computable: false, unknownModels: [...] } when a request used a model that is not in the table,
//   or null when no request reported usage.
export function cachingEffect(requests) {
    const parts = { uncached: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    let withoutCache = 0;
    let counted = 0;
    let assumedLifetime = 0;
    const unknownModels = new Set();
    for (const req of Array.isArray(requests) ? requests : []) {
        if (!requestTokens(req).hasUsage) continue;
        counted++;
        const cost = requestCost(req);
        if (!cost) {
            unknownModels.add(req.model || "unknown");
            continue;
        }
        if (cost.assumedLifetime) assumedLifetime++;
        for (const key of Object.keys(parts)) parts[key] += cost.parts[key];
        withoutCache += cost.withoutCache;
    }
    if (counted === 0) return null;
    if (unknownModels.size) return { computable: false, unknownModels: [...unknownModels] };
    const withCache = parts.uncached + parts.cacheWrite + parts.cacheRead + parts.output;
    const saved = withoutCache - withCache;
    return {
        computable: true,
        withCache,
        withoutCache,
        saved,
        savedPercent: withoutCache > 0 ? (saved / withoutCache) * 100 : null,
        parts,
        assumedLifetime,
        counted,
    };
}
