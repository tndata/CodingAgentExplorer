// Shared, pure helper (no DOM) for the model list the server keeps from the latest successful
// GET /v1/models response (ModelSpecsStore, sent over SignalR as "ModelSpecs"). The pages pass in
// what they received; this file holds no state of its own. Field names are the API's (snake_case).
// Nothing here is hard-coded: a model that is not in the list gives null, and the page shows "unknown".

// The models in a stored response: its data array, or [] when nothing has been captured.
export function modelListOf(specs) {
    return specs && typeof specs === "object" && Array.isArray(specs.data)
        ? specs.data.filter(m => m && typeof m === "object" && typeof m.id === "string")
        : [];
}

// The model entry for a model name as sent in a request, or null.
// Matches the id exactly, then ignoring case and surrounding spaces, then without a trailing
// "[...]" tag such as "[1m]". No prefix or family guessing: a near match is not the same model.
export function findModelSpecs(specs, modelId) {
    if (typeof modelId !== "string" || !modelId.trim()) return null;
    const models = modelListOf(specs);
    if (models.length === 0) return null;

    const exact = models.find(m => m.id === modelId);
    if (exact) return exact;

    const wanted = normalize(modelId);
    const loose = models.find(m => normalize(m.id) === wanted);
    if (loose) return loose;

    const withoutTag = withoutTrailingTag(wanted);
    if (withoutTag !== wanted) return models.find(m => normalize(m.id) === withoutTag) ?? null;
    return null;
}

// The model's context window (max_input_tokens) as a number, or null when unknown.
export function maxInputTokensOf(specs, modelId) {
    const model = findModelSpecs(specs, modelId);
    const n = model ? model.max_input_tokens : null;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

// The text without a trailing "[...]" tag: from the first "[" after the last "]" before the final "]".
// "a[b[c]" becomes "a", "x]y[z]" becomes "x]y"; text that does not end in such a tag is returned as is.
// String code instead of a regular expression, so the run time stays linear.
function withoutTrailingTag(text) {
    if (!text.endsWith("]")) return text;
    const inner = text.slice(0, -1);
    const open = inner.indexOf("[", inner.lastIndexOf("]") + 1);
    return open < 0 ? text : text.slice(0, open);
}

function normalize(id) {
    return id.trim().toLowerCase();
}
