// Pure ES module (no DOM) for the Token lab page: the count table (characters per token), the models and
// levels for the effort tool, and the rows of its chart. Imported by token-lab.js and scripts/test-token-lab.mjs.
// The server (Services/TokenLab.cs) sends the requests; this file only turns its results into what is shown.

import { buildModelsTable } from "./models-model.js";

// The same limits as in Services/TokenLab.cs (the test script checks that they agree).
export const MAX_OUTPUT_TOKENS = 32000;
export const MAX_TEXT_LENGTH = 200000;

// ---------- Texts to start with ----------

// Three samples of about the same length, so that their token counts can be compared.
export const SAMPLES = Object.freeze([
    {
        id: "english",
        label: "English",
        text: `The old lighthouse stands on a small island a few miles from the coast. For more than a hundred years a keeper lived there with his family, and every evening someone climbed the narrow stairs to light the lamp. In winter the storms could last for weeks, and no boat was able to reach the island. The family kept chickens, grew potatoes behind the house, and read the same books again and again.

Today the lamp is automatic, and nobody lives on the island. In summer a boat brings visitors twice a day. They walk along the path, look at the seabirds, and climb the stairs to see the view. On a clear day you can see the church in the village, the harbor, and the long white beach to the south. The guide tells them about the keepers, the storms, and the night when the whole crew of a fishing boat was saved.

Most visitors stay for an hour or two. They drink coffee in the old kitchen, buy a postcard, and take the last boat home before the sun goes down and the lamp starts to turn.`,
    },
    {
        id: "csharp",
        label: "C# code",
        text: `public sealed class OrderService
{
    private readonly IOrderRepository _repository;
    private readonly ILogger<OrderService> _logger;

    public OrderService(IOrderRepository repository, ILogger<OrderService> logger)
    {
        _repository = repository;
        _logger = logger;
    }

    public async Task<decimal> GetTotalAsync(int customerId, CancellationToken token)
    {
        var orders = await _repository.GetByCustomerAsync(customerId, token);
        decimal total = 0;

        foreach (var order in orders.Where(o => o.Status != OrderStatus.Cancelled))
        {
            foreach (var line in order.Lines)
            {
                total += line.Quantity * line.UnitPrice;
            }
        }

        if (total > 10_000)
        {
            total *= 0.95m; // Large customers get a discount
        }

        _logger.LogInformation("Customer {CustomerId}: {Total}", customerId, total);
        return Math.Round(total, 2);
    }
}`,
    },
    {
        id: "swedish",
        label: "Swedish",
        text: `Den gamla fyren står på en liten ö några kilometer från kusten. I mer än hundra år bodde en fyrvaktare där med sin familj, och varje kväll gick någon uppför den smala trappan för att tända lampan. På vintern kunde stormarna hålla i sig i flera veckor, och då kunde ingen båt nå ön. Familjen hade höns, odlade potatis bakom huset och läste samma böcker om och om igen.

I dag är lampan automatisk och ingen bor kvar på ön. På sommaren kommer en båt med besökare två gånger om dagen. De följer stigen, tittar på sjöfåglarna och går uppför trappan för att se utsikten. En klar dag ser man kyrkan i byn, hamnen och den långa vita stranden i söder. Guiden berättar om fyrvaktarna, om stormarna och om natten då hela besättningen på en fiskebåt räddades. Där finns också ett litet museum med gamla kartor och verktyg.

De flesta besökare stannar en timme eller två. De dricker kaffe i det gamla köket, köper ett vykort och tar sista båten hem innan solen går ner och lampan börjar snurra.`,
    },
]);

export const DEFAULT_PROMPT = "How many integers from 1 to 2027 are divisible by 3 or 5, but not by 7? Explain briefly, in plain text without Markdown or LaTeX.";

const EFFORT_LINES = ["sonnet", "opus", "haiku"];
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

// Characters as people count them: an emoji outside the basic plane is one character, not two.
export function charCount(text) {
    return typeof text === "string" ? [...text].length : 0;
}

export function formatNumber(n) {
    return n.toLocaleString("en-US");
}

// The setup steps at the top of the page, or null when nothing is missing (or the server has not spoken yet).
// "credential": the warning that says how to get a credential.
// "models": a credential is held, so only the "Load model list" button is left.
export const LOAD_BUTTON_LABEL = "Load model list";

export function setupOf({ credentialHeld = null, modelCount = 0 } = {}) {
    if (credentialHeld === null || (credentialHeld && modelCount > 0)) return null;
    if (credentialHeld) {
        return { step: "models", text: "One step left: load the model list. Both tools need it.", ways: [] };
    }
    return {
        step: "credential",
        text: "This page needs your API key. Send one prompt through the proxy, and CAE picks it up.",
        ways: [],
    };
}

// Why a button is disabled, or null when it can be used. credentialHeld is null until the server has spoken.
export function blockedReason({ credentialHeld = null, modelCount = 0, text = "", busy = false } = {}) {
    if (credentialHeld === null) return "Connecting...";
    if (!credentialHeld || modelCount === 0) return "Not ready yet, see the top of the page.";
    if (busy) return "Running...";
    if (!text.trim()) return "Type or paste a text first.";
    if (text.length > MAX_TEXT_LENGTH) return `The text is too long. The limit is ${formatNumber(MAX_TEXT_LENGTH)} characters.`;
    return null;
}

// ---------- Characters per token ----------

// One row per model, in the order of the Models page: { id, name, state, tokens, charsPerToken, difference, error }.
// results is a Map from model id to the server's "row" event; a model without one is "waiting", or
// "not counted" when the count is over. difference compares with the lowest count: "lowest" or "+310 (+31%)".
export function buildCountTable(specs, results, chars, running) {
    const models = buildModelsTable(specs).groups.flatMap(g => g.rows);
    const counted = [...results.values()].map(r => r.tokens).filter(n => typeof n === "number");
    const lowest = counted.length ? Math.min(...counted) : null;
    return models.map(({ id, displayName }) => {
        const row = { id, name: displayName, state: running ? "waiting" : "not counted", tokens: null, charsPerToken: null, difference: null, error: null };
        const result = results.get(id);
        if (!result) return row;
        if (typeof result.tokens !== "number") return { ...row, state: "failed", error: result.error || "Unknown error" };
        return {
            ...row,
            state: "counted",
            tokens: result.tokens,
            charsPerToken: result.tokens > 0 ? (chars / result.tokens).toFixed(2) : null,
            difference: differenceText(result.tokens, lowest),
        };
    });
}

function differenceText(tokens, lowest) {
    if (tokens === lowest) return "lowest";
    const more = `+${formatNumber(tokens - lowest)}`;
    return lowest > 0 ? `${more} (+${Math.round((tokens - lowest) / lowest * 100)}%)` : more;
}

// ---------- Effort levels ----------

// The Sonnet, Opus and Haiku models that list effort levels, in that order, newest first within a line:
// { id, name, levels, maxTokens, thinks }. thinks is false when the model has no adaptive thinking.
export function effortModelsOf(specs) {
    const groups = buildModelsTable(specs).groups;
    return EFFORT_LINES
        .flatMap(line => groups.find(g => g.line === line)?.rows ?? [])
        .map(row => ({
            id: row.id,
            name: row.displayName,
            levels: EFFORT_LEVELS.filter(level => row.detail.effort.items.includes(level)),
            maxTokens: Math.min(MAX_OUTPUT_TOKENS, row.maxTokens ?? MAX_OUTPUT_TOKENS),
            thinks: row.detail.thinking.items.includes("adaptive"),
        }))
        .filter(m => m.levels.length > 0);
}

// The warning next to the Run button.
export function costText(model) {
    if (!model) return "";
    const n = model.levels.length;
    return `This costs real money: ${n} ${n === 1 ? "request" : "requests"}. Each is hardcoded to stop at ${formatNumber(model.maxTokens)} output tokens (max_tokens).`;
}

export function thinkingNote(model) {
    return model && !model.thinks ? "This model has no adaptive thinking, so it runs without thinking here." : "";
}

// The chart rows, one per level: { level, state, thinking, answer, output, seconds, thinkingShare, answerShare,
// timeShare, note, error, text }. The shares are percentages of the longest bar, from zero, so bars compare truly.
// thinking and answer are null when the API did not report thinking: the bar then shows the whole output.
// results is a Map from level to { state: "running" | "stopped" } or the server's "done" event.
export function buildEffortRows(levels, results, running) {
    const done = levels.map(l => results.get(l)).filter(r => r?.kind === "done");
    const mostTokens = Math.max(0, ...done.map(r => r.outputTokens ?? 0));
    const mostTime = Math.max(0, ...done.map(r => r.durationMs ?? 0));
    return levels.map(level => {
        const r = results.get(level);
        if (r?.kind !== "done") {
            const state = r?.state ?? (running ? "waiting" : "not run");
            return { level, state, thinking: null, answer: null, output: null, seconds: null,
                thinkingShare: 0, answerShare: 0, timeShare: 0, note: null, error: null, text: "" };
        }
        const output = r.outputTokens ?? null;
        const thinking = output !== null && typeof r.thinkingTokens === "number" ? Math.min(r.thinkingTokens, output) : null;
        const answer = thinking === null ? null : output - thinking;
        return {
            level,
            state: r.error ? "failed" : "done",
            thinking, answer, output,
            seconds: typeof r.durationMs === "number" ? (r.durationMs / 1000).toFixed(1) : null,
            thinkingShare: share(thinking, mostTokens),
            answerShare: share(answer ?? output, mostTokens),
            timeShare: share(r.durationMs, mostTime),
            note: stopNote(r.stopReason),
            error: r.error || null,
            text: r.text || "",
        };
    });
}

function share(value, most) {
    return value > 0 && most > 0 ? value / most * 100 : 0;
}

// What to say about how the answer ended; null for a normal end.
export function stopNote(stopReason) {
    if (!stopReason || stopReason === "end_turn") return null;
    if (stopReason === "max_tokens") return "Hit the output limit: cut off";
    if (stopReason === "refusal") return "The model declined to answer";
    return `Stopped: ${stopReason}`;
}
