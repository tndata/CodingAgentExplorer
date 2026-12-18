// Cost page: where the tokens of one session in the buffer went, and why. This file keeps the page
// live over SignalR and handles the session dropdown; the panels are placeholders for now.
// It uses the same session rules as the Agent Timeline (isTimelineRequest), so both pages agree
// on which requests belong to a session.

import { sessionIdOf } from "./agents.js";
import { isTimelineRequest } from "./timeline-model.js";

const connection = new signalR.HubConnectionBuilder()
    .withUrl("/hub")
    .withAutomaticReconnect()
    .build();

let requests = [];
let modelSpecs = null;       // latest /v1/models response from the server, or null (see model-specs.js)
let selectedSession = null;  // null: follow the latest session

const summary = document.getElementById("summary");
const emptyState = document.getElementById("emptyState");
const panels = document.getElementById("panels");
const sessionFilter = document.getElementById("sessionFilter");
const sessionSelect = document.getElementById("sessionSelect");

connection.on("History", (history) => {
    requests = Array.isArray(history) ? history : [];
    render();
});

connection.on("NewRequest", (req) => {
    const idx = requests.findIndex(r => r.id === req.id);
    if (idx >= 0) requests[idx] = req;
    else requests.push(req);
    render();
});

connection.on("Cleared", () => {
    requests = [];
    selectedSession = null;
    render();
});

// Not part of the buffer: Clear leaves it, so "Cleared" does not reset it.
connection.on("ModelSpecs", (specs) => {
    modelSpecs = specs ?? null;
    render();
});

document.getElementById("clearBtn").addEventListener("click", () => {
    connection.invoke("ClearAll").catch(err => console.error("Clear failed:", err));
});

sessionSelect.addEventListener("change", () => {
    const sessions = listSessions(requests);
    const last = sessions[sessions.length - 1];
    // Picking the latest session means "follow the latest" again.
    selectedSession = last && sessionSelect.value === last.id ? null : sessionSelect.value;
    render();
});

try {
    await connection.start();
} catch (err) {
    console.error("SignalR connection error:", err);
}

// ---------- Sessions ----------

// The sessions in the buffer, oldest first: id, first timestamp and their session message requests.
function listSessions(all) {
    const byId = new Map();
    for (const req of all) {
        if (!isTimelineRequest(req)) continue;
        const id = sessionIdOf(req);
        const t = timeOf(req.timestamp);
        let s = byId.get(id);
        if (!s) {
            s = { id, firstTimestamp: req.timestamp, firstTime: t, requests: [] };
            byId.set(id, s);
        }
        s.requests.push(req);
        if (t < s.firstTime) {
            s.firstTime = t;
            s.firstTimestamp = req.timestamp;
        }
    }
    return [...byId.values()].sort((a, b) => a.firstTime - b.firstTime);
}

// Milliseconds since 1970, or +Infinity for a missing or bad timestamp (sorts last).
function timeOf(ts) {
    const t = ts ? Date.parse(ts) : Number.NaN;
    return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

// ---------- Rendering ----------

function render() {
    const sessions = listSessions(requests);
    if (selectedSession && !sessions.some(s => s.id === selectedSession)) selectedSession = null;
    const current = selectedSession
        ? sessions.find(s => s.id === selectedSession)
        : sessions[sessions.length - 1];

    renderSessionFilter(sessions, current);

    if (!current) {
        summary.textContent = "0 requests";
        emptyState.hidden = false;
        panels.hidden = true;
        return;
    }

    const n = current.requests.length;
    summary.textContent = `${n} ${n === 1 ? "request" : "requests"}`;
    emptyState.hidden = true;
    panels.hidden = false;
    // Panels are filled in later steps (Panel 1 first); modelSpecs is kept for the context limit.
}

// The dropdown appears only when the buffer holds more than one session.
function renderSessionFilter(sessions, current) {
    sessionFilter.hidden = sessions.length <= 1;
    if (sessions.length <= 1) {
        sessionSelect.replaceChildren();
        return;
    }
    const options = sessions.map((s, i) => {
        const opt = document.createElement("option");
        opt.value = s.id;
        const latest = i === sessions.length - 1 ? ", latest" : "";
        opt.textContent = `${formatTime(s.firstTimestamp)}  ${s.id.slice(0, 8)} (${s.requests.length} req${latest})`;
        opt.title = `Session ${s.id}`;
        return opt;
    });
    sessionSelect.replaceChildren(...options);
    sessionSelect.value = current.id;
}

function formatTime(ts) {
    if (!ts) return "-";
    return new Date(ts).toLocaleTimeString("en-US", { hour12: false });
}
