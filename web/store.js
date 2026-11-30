import { uploadLibraryImage } from "./library.js";
import { JPEG_PREFIX } from "./shared.js";

const SCRAPBOOK_KEY = "sidekick.scrapbook";
const HISTORY_KEY = "sidekick.history";
const MAX_MEMORIES = 20;
const MAX_SESSIONS = 30;

/** Renderers app.js registers at boot, so the store never imports the UI. */
const hooks = {};
export function connectStore({ renderHistory, renderMemories }) {
  Object.assign(hooks, { renderHistory, renderMemories });
}

export let activeConversation = null;
export let memories = loadMemories();
export let sessions = loadHistory();
// Backfill memories saved before sync existed (the server ignores duplicates).
for (const memory of [...memories].reverse()) void syncMemory(memory);

/** The conversation new turns go to, started on first use. */
export function openConversation() {
  return activeConversation ??= newSession();
}

export function closeConversation() {
  activeConversation = null;
}

function loadMemories() {
  try {
    const stored = JSON.parse(localStorage.getItem(SCRAPBOOK_KEY));
    if (Array.isArray(stored)) {
      return stored.filter((entry) =>
        typeof entry?.image === "string" && entry.image.startsWith(JPEG_PREFIX) &&
        typeof entry.label === "string" &&
        typeof entry.caption === "string" &&
        Number.isFinite(Date.parse(entry.time))
      ).slice(0, MAX_MEMORIES);
    }
  } catch (error) {
    console.warn("Could not load scrapbook.", error);
  }
  return [];
}

export async function syncMemory(memory) {
  try {
    const response = await fetch("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(memory),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    console.warn("Could not sync memory to the trip folder.", error);
  }
}

export function addMemory(memory, source) {
  const { image, label, caption, time } = memory;
  void uploadLibraryImage({ image, source, kind: "memory", label, caption });
  memories = [memory, ...memories].slice(0, MAX_MEMORIES);
  hooks.renderMemories();
  try {
    localStorage.setItem(SCRAPBOOK_KEY, JSON.stringify(memories));
    return { saved: true, label, time };
  } catch (error) {
    console.warn("Could not store scrapbook.", error);
    return { saved: true, persisted: false, label, time };
  }
}

function loadHistory() {
  try {
    const stored = JSON.parse(localStorage.getItem(HISTORY_KEY));
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.id === "string" && Number.isFinite(Date.parse(new Date(item.startedAt))) && Array.isArray(item.turns)) : [];
  } catch {
    return [];
  }
}

export function saveHistory() {
  sessions = sessions.slice(0, MAX_SESSIONS);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(sessions));
  } catch (error) {
    console.warn("Could not save history.", error);
  }
  hooks.renderHistory();
}

export function removeSession(session) {
  sessions = sessions.filter((item) => item !== session);
  saveHistory();
}

function newSession() {
  return { id: crypto.randomUUID?.() || String(Date.now()), startedAt: Date.now(), title: "", turns: [] };
}

/** Change a recorded turn's text, or remove the turn when no text is left. */
export function amendTurn(session, turn, text) {
  const index = session.turns.indexOf(turn);
  if (index < 0) return;
  if (text.trim()) turn.text = text.trim();
  else session.turns.splice(index, 1);
  saveHistory();
}

export function recordTurn(session, role, text, { sources, attachments: shared, book, confirm } = {}) {
  if (!session || !text?.trim()) return;
  const turn = {
    role, text: text.trim(), at: Date.now(),
    ...(sources?.length ? { sources } : {}),
    ...(shared?.length ? { attachments: shared } : {}),
    ...(book?.id ? { book: { id: book.id } } : {}),
    ...(confirm === true ? { confirm } : {}),
  };
  if (!session.turns.length) sessions.unshift(session);
  session.turns.push(turn);
  if (!session.title && role === "user") session.title = turn.text.slice(0, 40);
  saveHistory();
  return turn;
}
