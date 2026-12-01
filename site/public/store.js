import { access, api } from "./auth.js";
import { JPEG_PREFIX } from "./shared.js";

const SCRAPBOOK_KEY = "sidekick.scrapbook";
const HISTORY_KEY = "sidekick.history";
/** The conversation this tab is in, so a reload picks it up again (per tab, like the call). */
const ACTIVE_KEY = "sidekick.active";
const MAX_MEMORIES = 20;
const MAX_SESSIONS = 30;
/** Scrapbook photos live in IndexedDB; `sidekick.scrapbook` keeps only their labels, which fit its 5 MB. */
const PHOTO_DB = "sidekick";
const PHOTO_STORE = "photos";
/**
 * Whose chats and scrapbook this device holds, on the ChatGPT Site: "visitor:<opaque id from /api/auth/me>". Many
 * ChatGPT accounts can use one browser profile, so the device keeps one visitor's at a time.
 */
const HOLDER_KEY = "sidekick.holder";

/** Renderers app.js registers at boot, so the store never imports the UI. */
const hooks = {};
/**
 * Where conversations and memories are kept. The owner's (and an open host's) stay on the device: localStorage, with
 * photos in IndexedDB. A guest's stay in the tab and nothing of the device's is read: the chats in sessionStorage,
 * the memories only in memory, so the browser drops them with the tab.
 */
let device = true;
/** Who signed in: "owner", "guest", "visitor" or "open". */
let kind = null;
let saved = null;
/** On the ChatGPT Site, "visitor:<id>" this tab keeps data for; the device holds it until another visitor signs in. */
let holder = null;

/** Called once the page may reach the server and knows who signed in. Loading photos also syncs old-format memories to
 * the trip folder. */
export function connectStore({ renderHistory, renderMemories, kind: signedInAs }) {
  Object.assign(hooks, { renderHistory, renderMemories });
  kind = signedInAs;
  device = kind !== "guest";
  try {
    saved = device ? localStorage : sessionStorage;
  } catch {}
  const cleared = kind === "visitor" ? keepForVisitor(access.visitor) : null;
  if (kind === "visitor") addEventListener("storage", ({ key }) => { if (key === HOLDER_KEY || key === null) stillHolder(); });
  sessions = loadHistory();
  activeConversation = sessions.find(({ id }) => id === readActive()) ?? null;
  memories = device ? loadMemories() : [];
  photosReady = !device ? Promise.resolve() : cleared ? cleared.then(loadPhotos) : loadPhotos();
}

/**
 * A ChatGPT visitor other than the one whose chats this device holds (or one we cannot name): remove the earlier
 * visitor's chats, scrapbook and photos before anything is read, and hold this visitor's from now on. Resolves once
 * the photo store is gone; null when the device already holds this visitor's.
 */
function keepForVisitor(id) {
  holder = id ? `visitor:${id}` : "";
  try {
    if (holder && localStorage.getItem(HOLDER_KEY) === holder) return null;
    for (const key of [HISTORY_KEY, SCRAPBOOK_KEY]) localStorage.removeItem(key);
    if (holder) localStorage.setItem(HOLDER_KEY, holder);
    else localStorage.removeItem(HOLDER_KEY);
    sessionStorage.removeItem(ACTIVE_KEY);
  } catch {}
  return deletePhotos();
}

/**
 * False once another visitor took this device (in another tab, or this one's holder never set): from then on this tab
 * keeps what it has in the tab only, as a guest's would, so a late reply or save never lands in the next visitor's data.
 */
function stillHolder() {
  if (kind !== "visitor" || !device) return device;
  let current = null;
  try {
    current = localStorage.getItem(HOLDER_KEY);
  } catch {}
  if (holder && current === holder) return true;
  device = false;
  photoDb = false;
  try {
    saved = sessionStorage;
  } catch {
    saved = null;
  }
  void photoDbOpen?.then((db) => db.close(), () => {});
  photoDbOpen = null;
  return false;
}

function deletePhotos() {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(PHOTO_DB);
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

export let chatMemory = null;
let memoryTimer;

export function earlierMemoryTurns() {
  if (!chatMemory?.enabled) return [];
  return sessions.flatMap(chat => chat.turns.filter(turn => turn.role === "user" && turn.text?.trim() &&
    !("memoryId" in turn) && !turn.attachments?.length && turn.at > chatMemory.cutoff));
}

export function includeEarlierChats() {
  const memoryEligibleAt = Date.now();
  for (const turn of earlierMemoryTurns()) Object.assign(turn, { memoryId: newId(), memoryEligibleAt });
  saveHistory();
  scheduleMemory(0);
}


export async function connectChatMemory({ changed }) {
  if (kind !== "owner" || !device || !saved || !navigator.locks) return;
  const { openChatMemory, MEMORY_KEY } = await import("./chat-memory.js");
  try {
    chatMemory = await openChatMemory({
      storage: saved, locks: navigator.locks, history: loadHistory, changed,
      async extract(turns, facts, signal) {
        const response = await api("/api/chat-memory/extract", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turns, facts }), signal,
        });
        if (!response.ok) throw new Error("Could not update chat memory.");
        return (await response.json()).facts;
      },
    });
  } catch {
    return;
  }
  addEventListener("storage", event => {
    if ([MEMORY_KEY, HISTORY_KEY, null].includes(event.key)) changed();
  });
  scheduleMemory();
}

function scheduleMemory(delay = 15000) {
  if (!chatMemory?.enabled) return;
  clearTimeout(memoryTimer);
  memoryTimer = setTimeout(() => {
    // A failed checkpoint leaves its turns pending for the next change or visit.
    void chatMemory?.checkpoint().catch(() => {});
  }, delay);
}

function checkpointTurn(turn) {
  if (turn?.memoryId && !turn.provisional) {
    scheduleMemory(/^(?:please\s+)?remember\s+(?:this|that)\b/i.test(turn.text) ? 0 : 15000);
  }
}

export let sessions = [];
export let activeConversation = null;
/**
 * Memories newest first: `{ id, label, caption, time, source, shared, image }`, `image` a JPEG data URL once its photo
 * is loaded, `shared` once the user put it in the Library.
 */
export let memories = [];
/**
 * True once the photo store is open and the old inline photos have moved into it; until then, and when IndexedDB
 * cannot be used, the scrapbook keeps its photos inline, as before.
 */
let photoDb = false;
let photoDbOpen = null;
let photosReady = null;

function readActive() {
  try {
    return sessionStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

function rememberActive() {
  try {
    if (activeConversation) sessionStorage.setItem(ACTIVE_KEY, activeConversation.id);
    else sessionStorage.removeItem(ACTIVE_KEY);
  } catch {}
}

/** The conversation new turns go to, started on first use. */
export function openConversation() {
  if (!activeConversation) {
    activeConversation = newSession();
    rememberActive();
  }
  return activeConversation;
}

export function closeConversation() {
  if (activeConversation) scheduleMemory(0);
  activeConversation = null;
  rememberActive();
}

/** Carry on a past conversation: new turns, typed or spoken, go to it. */
export function continueConversation(session) {
  activeConversation = session;
  rememberActive();
}

function newId() {
  return crypto.randomUUID?.() || String(Date.now()) + Math.random().toString(36).slice(2);
}

/** Saved entries: the current shape (an id, photo in IndexedDB) or the old one with the photo inline. */
function loadMemories() {
  try {
    const stored = JSON.parse(localStorage.getItem(SCRAPBOOK_KEY));
    if (Array.isArray(stored)) {
      return stored.filter((entry) =>
        (typeof entry?.id === "string" || (typeof entry?.image === "string" && entry.image.startsWith(JPEG_PREFIX))) &&
        typeof entry.label === "string" &&
        typeof entry.caption === "string" &&
        Number.isFinite(Date.parse(entry.time))
      ).slice(0, MAX_MEMORIES).map((entry) => ({ ...entry, id: entry.id ?? newId() }));
    }
  } catch (error) {
    console.warn("Could not load scrapbook.", error);
  }
  return [];
}

function openPhotos() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PHOTO_DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(PHOTO_STORE);
    request.onsuccess = () => {
      // Another tab clearing the store (a new visitor, or Remove from this device) is never blocked by this one.
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("The photo store is blocked by another tab."));
  });
}

/** One IndexedDB transaction on the photo store; resolves with each request's result once it has committed. */
function photoTransaction(mode, use) {
  photoDbOpen ??= openPhotos();
  return photoDbOpen.then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(PHOTO_STORE, mode);
    const requests = use(transaction.objectStore(PHOTO_STORE));
    transaction.oncomplete = () => resolve(requests.map((request) => request.result));
    transaction.onerror = transaction.onabort = () => reject(transaction.error);
  }));
}

/**
 * Move inline photos (the old format) into IndexedDB, then load every photo. The labels are rewritten without their
 * photos only after the move has committed, so a failure keeps the old scrapbook as it was. Memories that are moved
 * are also sent to the trip folder once, as memories saved before sync existed were (the server ignores duplicates).
 */
async function loadPhotos() {
  const inline = memories.filter(({ image }) => image);
  try {
    if (inline.length) await photoTransaction("readwrite", (store) => inline.map(({ id, image }) => store.put(image, id)));
    else await photoTransaction("readonly", () => []);
    photoDb = true;
    if (inline.length) {
      saveMemories();
      for (const memory of [...inline].reverse()) void syncMemory(memory);
    }
    const missing = memories.filter(({ image }) => !image);
    const images = await photoTransaction("readonly", (store) => missing.map(({ id }) => store.get(id)));
    missing.forEach((memory, index) => { memory.image = images[index]; });
    // A label whose photo is gone (site data partly cleared) has nothing to show.
    memories = memories.filter(({ image }) => typeof image === "string" && image.startsWith(JPEG_PREFIX));
  } catch (error) {
    console.warn("Could not open the scrapbook's photo store; photos stay in local storage.", error);
    // Entries whose photo is in the unreachable store stay listed (and saved), unshown, for when it opens again.
    photoDb = false;
  }
  hooks.renderMemories?.();
}

function saveMemories(list = memories) {
  if (!stillHolder()) return;
  const entries = photoDb ? list.map(({ image, ...entry }) => entry) : list;
  localStorage.setItem(SCRAPBOOK_KEY, JSON.stringify(entries));
}

/** Send a memory to the owner's trip folder. Anyone else's stay on their device (a guest's, in their tab). */
export async function syncMemory(memory) {
  if (kind !== "owner") return;
  try {
    const response = await api("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(memory),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    console.warn("Could not sync memory to the trip folder.", error);
  }
}

/**
 * Keep a memory in the scrapbook. Resolves (never rejects) once it is stored, or with `persisted: false` and the
 * scrapbook as it was. Its photo goes in first, then the list; the photo of a memory pushed out goes only after that.
 */
export async function addMemory(memory, source) {
  const { image, label, caption, time } = memory;
  await photosReady;
  const entry = { id: newId(), label, caption, time, source, image };
  stillHolder();
  try {
    if (photoDb) await photoTransaction("readwrite", (store) => [store.put(image, entry.id)]);
    const kept = [entry, ...memories];
    saveMemories(kept.slice(0, MAX_MEMORIES));
    memories = kept.slice(0, MAX_MEMORIES);
    const evicted = kept.slice(MAX_MEMORIES);
    if (photoDb && evicted.length) {
      photoTransaction("readwrite", (store) => evicted.map(({ id }) => store.delete(id)))
        .catch((error) => console.warn("Could not remove an old scrapbook photo.", error));
    }
    hooks.renderMemories();
    return { saved: true, label, time };
  } catch (error) {
    console.warn("Could not store scrapbook.", error);
    if (photoDb) photoTransaction("readwrite", (store) => [store.delete(entry.id)]).catch(() => {});
    return { saved: true, persisted: false, label, time };
  }
}

/**
 * Mark a memory shared to the Library. Only its flag changes in the list as stored now, so a tab opened earlier never
 * writes back its older list over memories another tab saved since.
 */
export async function markShared(memory) {
  memory.shared = true;
  await photosReady;
  if (!stillHolder()) return;
  try {
    const stored = JSON.parse(localStorage.getItem(SCRAPBOOK_KEY));
    const entry = Array.isArray(stored) && stored.find((item) => item?.id === memory.id ||
      (!item?.id && item?.time === memory.time && item?.label === memory.label));
    if (!entry) return;
    entry.shared = true;
    localStorage.setItem(SCRAPBOOK_KEY, JSON.stringify(stored));
  } catch (error) {
    console.warn("Could not store scrapbook.", error);
  }
}

function loadHistory() {
  try {
    const stored = JSON.parse(saved.getItem(HISTORY_KEY));
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.id === "string" && Number.isFinite(Date.parse(new Date(item.startedAt))) && Array.isArray(item.turns)) : [];
  } catch {
    return [];
  }
}

export function saveHistory() {
  const evicted = sessions.slice(MAX_SESSIONS);
  sessions = sessions.slice(0, MAX_SESSIONS);
  stillHolder();
  try {
    saved.setItem(HISTORY_KEY, JSON.stringify(sessions));
  } catch (error) {
    console.warn("Could not save history.", error);
  }
  for (const chat of evicted) void chatMemory?.change("evict", chat.id);
  hooks.renderHistory();
}

/** Remove the owner's chats and scrapbook from this device: the history, the scrapbook labels and the photo store. */
export async function forgetDevice() {
  clearTimeout(memoryTimer);
  await chatMemory?.wipe();
  chatMemory = null;
  // From here on this page keeps what is left of it in the tab only, as a guest's would, so a late save puts nothing back.
  device = false;
  photoDb = false;
  try {
    saved = sessionStorage;
  } catch {
    saved = null;
  }
  for (const key of [HISTORY_KEY, SCRAPBOOK_KEY, HOLDER_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {}
  }
  const db = await photoDbOpen?.catch(() => null);
  db?.close();
  await deletePhotos();
}

export async function removeSession(session) {
  if (chatMemory) await chatMemory.change("exclude", session.id);
  sessions = sessions.filter((item) => item !== session);
  saveHistory();
}

function newSession() {
  return { id: newId(), startedAt: Date.now(), title: "", turns: [] };
}

/**
 * Change a recorded turn's text, or remove the turn when no text is left; a conversation left with no turns leaves the
 * history until its next turn. A title taken from the turn follows it.
 */
export function amendTurn(session, turn, text, { finalized = false } = {}) {
  const index = session.turns.indexOf(turn);
  if (index < 0) return;
  if (session.title && session.title === turn.text.slice(0, 40)) session.title = "";
  if (finalized && turn.provisional) {
    delete turn.provisional;
    if (turn.memoryId) turn.memoryEligibleAt = Date.now();
  }
  if (text.trim()) turn.text = text.trim();
  else session.turns.splice(index, 1);
  if (!session.title) session.title = session.turns.find(({ role }) => role === "user")?.text.slice(0, 40) ?? "";
  if (!session.turns.length) sessions = sessions.filter((item) => item !== session);
  saveHistory();
  if (finalized) checkpointTurn(turn);
}

export function recordTurn(session, role, text, { sources, attachments: shared, book, confirm, before, provisional, generated, memorySources } = {}) {
  if (!session || !text?.trim()) return;
  const turn = {
    role, text: text.trim(), at: Date.now(),
    ...(chatMemory && role === "assistant" ? { memorySources: [...(memorySources ?? [])] } : {}),
    ...(chatMemory && role === "user" ? { memoryId: chatMemory.enabled && !generated ? newId() : null } : {}),
    ...(chatMemory && provisional ? { provisional: true } : {}),
    ...(sources?.length ? { sources } : {}),
    ...(shared?.length ? { attachments: shared } : {}),
    ...(book?.id ? { book: { id: book.id } } : {}),
    ...(confirm === true ? { confirm } : {}),
  };
  if (!sessions.includes(session)) sessions.unshift(session);
  const next = before ? session.turns.indexOf(before) : -1;
  if (next < 0) session.turns.push(turn);
  else session.turns.splice(next, 0, turn);
  if (!session.title && role === "user") session.title = turn.text.slice(0, 40);
  saveHistory();
  checkpointTurn(turn);
  return turn;
}
