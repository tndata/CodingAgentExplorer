// Token lab page: two small tools that send test requests from the server with the held credential.
// The page sends only a text and a model id over SignalR; it never sees the key. The results stream back to
// this page alone. The tables and texts are built in token-lab-model.js. All values are inserted as text.

import { loadErrorText } from "./models-model.js";
import {
    blockedReason, buildCountTable, buildEffortRows, charCount, costText, DEFAULT_PROMPT, effortModelsOf, formatNumber,
    SAMPLES, setupOf, thinkingNote,
} from "./token-lab-model.js";

const connection = new signalR.HubConnectionBuilder()
    .withUrl("/hub")
    .withAutomaticReconnect()
    .build();

let modelSpecs = null;          // the stored /v1/models response, or null
let credentialHeld = null;      // null until the server has said whether it holds a credential
let loading = false;
let loadError = null;

const count = { running: false, text: null, results: new Map(), error: null, subscription: null };
const effort = { running: false, model: null, results: new Map(), error: null, subscription: null, startedAt: 0 };

const byId = (id) => document.getElementById(id);
const countText = byId("countText");
const effortText = byId("effortText");
const effortModel = byId("effortModel");

connection.on("ModelSpecs", (specs) => {
    modelSpecs = specs ?? null;
    renderModelChoice();
    render();
});

connection.on("CredentialState", (state) => {
    credentialHeld = state?.held === true;
    render();
});

connection.onreconnecting(() => { credentialHeld = null; render(); });
connection.onclose(() => { credentialHeld = null; render(); });

// The start texts are filled in once, when the page loads, and only into an empty box (a browser may restore
// what was typed before a reload). Nothing later, such as a reconnect, changes the boxes.
if (!countText.value) countText.value = SAMPLES[0].text;
if (!effortText.value) effortText.value = DEFAULT_PROMPT;

byId("samples").append(...SAMPLES.map(sample => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lab-btn lab-sample";
    button.textContent = sample.label;
    button.addEventListener("click", () => {
        countText.value = sample.text;
        countText.scrollTop = 0;
        // A new sample starts over: the old table goes away, and a count that is still running is cancelled.
        count.subscription?.dispose();
        Object.assign(count, { running: false, text: null, results: new Map(), error: null, subscription: null });
        render();
    });
    return button;
}));

countText.addEventListener("input", render);
effortText.addEventListener("input", render);
effortModel.addEventListener("change", render);

byId("loadBtn").addEventListener("click", async () => {
    if (loading || !credentialHeld) return;
    loading = true;
    loadError = null;
    render();
    try {
        loadError = loadErrorText(await connection.invoke("LoadModelOverview"));
    } catch (err) {
        console.error("Load model list failed:", err);
        loadError = loadErrorText(null);
    }
    loading = false;
    render();
});

// ---------- Characters per token ----------

byId("countBtn").addEventListener("click", () => {
    if (count.running) return;
    Object.assign(count, { running: true, text: countText.value, results: new Map(), error: null });
    render();
    count.subscription = connection.stream("CountTokens", count.text).subscribe({
        next(event) {
            if (event.kind === "refused") count.error = event.error;
            else count.results.set(event.model, event);
            render();
        },
        complete() { endCount(null); },
        error(err) {
            console.error("Count failed:", err);
            endCount("The count was interrupted.");
        },
    });
});

function endCount(error) {
    count.running = false;
    count.subscription = null;
    count.error = error ?? count.error;
    render();
}

// ---------- Effort levels ----------

byId("runBtn").addEventListener("click", () => {
    if (effort.running) return;
    const model = selectedModel();
    if (!model) return;
    Object.assign(effort, { running: true, model, results: new Map(), error: null });
    render();
    renderAnswers();
    effort.subscription = connection.stream("RunEffortLevels", model.id, effortText.value).subscribe({
        next(event) {
            if (event.kind === "refused") {
                effort.error = event.error;
            } else if (event.kind === "started") {
                effort.startedAt = Date.now();
                effort.results.set(event.level, { state: "running" });
            } else {
                effort.results.set(event.level, event);
                renderAnswers();
            }
            render();
        },
        complete() { endRun(null); },
        error(err) {
            console.error("Effort run failed:", err);
            endRun("The run was interrupted.");
        },
    });
});

// Disposing the stream cancels it on the server, which drops the running request and starts no more levels.
byId("stopBtn").addEventListener("click", () => {
    if (!effort.running) return;
    effort.subscription?.dispose();
    endRun("Stopped. Tokens the model had already produced may still be charged.");
});

function endRun(error) {
    for (const [level, result] of effort.results) {
        if (result.state === "running") effort.results.set(level, { state: "stopped" });
    }
    effort.running = false;
    effort.subscription = null;
    effort.error = error ?? effort.error;
    render();
}

// The seconds of the running level tick while it waits.
setInterval(() => { if (effort.running) renderEffortTable(); }, 1000);

function selectedModel() {
    return effortModelsOf(modelSpecs).find(m => m.id === effortModel.value) ?? null;
}

function renderModelChoice() {
    const chosen = effortModel.value;
    const models = effortModelsOf(modelSpecs);
    effortModel.replaceChildren(...models.map(m => new Option(m.name, m.id)));
    if (models.some(m => m.id === chosen)) effortModel.value = chosen;
}

// ---------- Rendering ----------

render();

try {
    await connection.start();
} catch (err) {
    console.error("SignalR connection error:", err);
}

function render() {
    const modelCount = modelSpecs?.data?.length ?? 0;
    renderSetup(modelCount);

    const chars = charCount(countText.value);
    byId("countChars").textContent = `${formatNumber(chars)} ${chars === 1 ? "character" : "characters"}`;
    const countBlocked = blockedReason({ credentialHeld, modelCount, text: countText.value, busy: count.running });
    byId("countBtn").disabled = countBlocked !== null;
    byId("countHint").textContent = countBlocked ?? "";
    show("countError", count.error);
    renderCountTable();

    const model = selectedModel();
    let runBlocked = blockedReason({ credentialHeld, modelCount, text: effortText.value, busy: effort.running });
    if (runBlocked === null && !model) runBlocked = "The model list has no Sonnet, Opus or Haiku model with effort levels.";
    byId("runBtn").disabled = runBlocked !== null;
    byId("runHint").textContent = runBlocked ?? "";
    byId("stopBtn").disabled = !effort.running;
    effortModel.disabled = effort.running || !model;
    show("costNote", [costText(model), thinkingNote(model)].filter(Boolean).join(" "));
    show("runError", effort.error);
    renderEffortTable();
}

function renderSetup(modelCount) {
    const setup = setupOf({ credentialHeld, modelCount });
    byId("setup").hidden = setup === null;
    if (setup === null) return;
    byId("setupText").textContent = setup.text;
    byId("setupWays").hidden = setup.ways.length === 0;
    byId("setupWays").replaceChildren(...setup.ways.map(way => {
        const li = document.createElement("li");
        const label = document.createElement("strong");
        label.textContent = way.label;
        li.append(label, ` ${way.text}`);
        return li;
    }));
    byId("loadBtn").parentElement.hidden = setup.step !== "models";
    byId("loadBtn").disabled = setup.step !== "models" || loading;
    byId("loadStatus").textContent = loading ? "Loading..." : "";
    show("loadError", loadError);
}

function show(id, text) {
    byId(id).textContent = text ?? "";
    byId(id).hidden = !text;
}

function renderCountTable() {
    const started = count.text !== null && (count.running || count.results.size > 0);
    byId("countResult").hidden = !started;
    if (!started) return;
    show("countStale", countText.value === count.text ? "" : "The text has changed since this count.");
    byId("countRows").replaceChildren(...buildCountTable(modelSpecs, count.results, charCount(count.text), count.running).map(row => {
        const name = cell(row.name, "lab-name");
        name.title = row.id;
        if (row.state === "failed") return tableRow(name, messageCell(row.error, 3, "lab-failed"));
        if (row.state !== "counted") return tableRow(name, messageCell(`${row.state}${row.state === "waiting" ? "..." : ""}`, 3, "muted"));
        return tableRow(name, cell(formatNumber(row.tokens), "num"), cell(row.charsPerToken ?? "-", "num lab-ratio"), cell(row.difference, "num"));
    }));
}

function effortRows() {
    return buildEffortRows(effort.model.levels, effort.results, effort.running);
}

function renderEffortTable() {
    const started = effort.model !== null && (effort.running || effort.results.size > 0);
    byId("effortResult").hidden = !started;
    if (!started) return;
    byId("effortHeading").textContent = effort.model.name;
    byId("effortRows").replaceChildren(...effortRows().map(row => {
        const level = cell(row.level, "lab-name");
        if (row.state === "failed") {
            return tableRow(level, messageCell(row.error, 5, "lab-failed"));
        }
        if (row.state !== "done") {
            const text = row.state === "running"
                ? `running, ${Math.floor((Date.now() - effort.startedAt) / 1000)} s`
                : row.state;
            return tableRow(level, messageCell(text, 5, "muted"));
        }
        const thinking = cell(row.thinking === null ? "not reported" : formatNumber(row.thinking), "num");
        const answerTokens = row.answer ?? row.output;
        const answer = cell(answerTokens === null ? "not reported" : formatNumber(answerTokens), "num");
        if (row.answer === null && row.output !== null) answer.title = "All output tokens: the API did not say how many were thinking";
        const bars = document.createElement("td");
        bars.className = "lab-bars";
        bars.append(track(bar("thinking", row.thinkingShare), bar("answer", row.answerShare)));
        if (row.note) {
            const note = document.createElement("div");
            note.className = "lab-limit";
            note.textContent = row.note;
            bars.append(note);
        }
        const total = cell(row.output === null ? "not reported" : formatNumber(row.output), "num lab-ratio");
        return tableRow(level, cell(row.seconds ?? "-", "num"), thinking, answer, total, bars);
    }));
}

// Only called when an answer arrives or a new run starts, so reading or selecting an answer is not disturbed.
function renderAnswers() {
    byId("answers").replaceChildren(...effortRows().filter(row => row.state === "done" || row.text).map(row => {
        const card = document.createElement("article");
        card.className = "lab-answer";
        const title = document.createElement("h4");
        title.textContent = row.level;
        const text = document.createElement("pre");
        text.tabIndex = 0;
        text.textContent = row.text || "(no answer text)";
        card.append(title);
        const problem = row.error ?? row.note;
        if (problem) {
            const note = document.createElement("p");
            note.className = "lab-limit";
            note.textContent = problem;
            card.append(note);
        }
        card.append(text);
        return card;
    }));
}

function tableRow(...cells) {
    const tr = document.createElement("tr");
    tr.append(...cells);
    return tr;
}

function cell(text, className) {
    const td = document.createElement("td");
    td.className = className;
    td.textContent = text;
    return td;
}

function messageCell(text, span, className) {
    const td = cell(text, className);
    td.colSpan = span;
    return td;
}

function track(...bars) {
    const div = document.createElement("div");
    div.className = "lab-track";
    div.append(...bars);
    return div;
}

function bar(kind, share) {
    const div = document.createElement("div");
    div.className = `lab-bar lab-bar-${kind}`;
    div.style.width = `${share}%`;
    return div;
}
