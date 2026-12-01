import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { GUESTS_DIR, forgetGuest, guestDir } from "./book/store.js";

/**
 * What one OpenAI key may spend in a day of the owner's ElevenLabs key and this server's disk, however many sessions
 * it opens; and the most one upload may be.
 */
export const GUEST_LIMITS = Object.freeze({
  books: 2, narrateChars: 6000, uploadBytes: 150 * 1024 * 1024, videos: 3, fileBytes: 40 * 1024 * 1024,
  scribeSeconds: 10 * 60, videoAudioSeconds: 3 * 60,
});
/** What every guest together may spend in a day. */
const DAY_LIMITS = Object.freeze({ books: 20, narrateChars: 60_000, uploadBytes: 3 * 1024 ** 3, videos: 30, scribeSeconds: 60 * 60 });
/** Across every guest: book and reel runs at once, live sessions, and live sessions on one key. */
const SERVER_LIMITS = Object.freeze({ jobs: 2, sessions: 25, keySessions: 2 });
/** After the tab says it is leaving, this long for a reload or another tab to speak up. */
const GRACE_MS = 45_000;
/** With no beacon (a crash, a pocketed phone), this much silence ends the session; longer while its book is made. */
const IDLE_MS = 5 * 60_000;
const IDLE_JOB_MS = 15 * 60_000;
const SWEEP_MS = 30_000;
const SALT = randomBytes(16);

/**
 * GuestSession { id, token, keyTag, lastSeen, leavingAt, controller, work: Set<Work>, closing }. `token` is the
 * sk_guest cookie; `id` names the folder and the books.
 *
 * Lifecycle: open (closing is null) → closing (wipe started: no new work, controller aborted, work drained) → gone
 * (folder removed). `controller.signal` is the guest's env.signal, so every provider call made for the session stops
 * when it closes. Work { job, done } is a book or reel run (job: true, which holds one of the server's job slots) or
 * a request's disk write; wipe waits for all of it before it removes the folder.
 */
const guests = new Map();

/**
 * Guest sessions live in RAM only, so a restart ends them all: the server removes every guest folder when it starts.
 * Only server start calls this, so a script or test can import this module without touching data/guests.
 */
export function clearGuestFolders() {
  return rm(GUESTS_DIR, { recursive: true, force: true });
}
/** Spend for `day`: per key tag, and by every guest together. */
const daily = { day: "", keys: new Map(), all: null };

const httpError = (status, message, code) => Object.assign(new Error(message), { status, expose: true, code });
const gone = () => httpError(401, "Your guest session ended. Sign in again to carry on.", "session_gone");
const nothing = () => ({ books: 0, narrateChars: 0, uploadBytes: 0, videos: 0, scribeSeconds: 0 });

export const keyTag = (key) => createHash("sha256").update(SALT).update(key).digest("hex").slice(0, 16);

export function findGuest(token) {
  return typeof token === "string" ? guests.get(token) ?? null : null;
}

/** A new session for a key already proven to work. Throws 503 when the server is full, 429 when the key is. */
function openGuest(key) {
  const tag = keyTag(key);
  if (guests.size >= SERVER_LIMITS.sessions) throw httpError(503, "Sidekick has too many guests right now. Try again in a few minutes.");
  if ([...guests.values()].filter((session) => session.keyTag === tag).length >= SERVER_LIMITS.keySessions) {
    throw httpError(429, "This key already has two guest sessions open. End one, or try again in a few minutes.");
  }
  const session = {
    id: randomBytes(8).toString("hex"), token: randomBytes(16).toString("base64url"), keyTag: tag,
    lastSeen: Date.now(), leavingAt: null, controller: new AbortController(), work: new Set(), closing: null,
  };
  guests.set(session.token, session);
  console.log(`Guest ${session.id} joined (${guests.size} live).`);
  return session;
}

/** True when `key` is the one `current` (this browser's live session, or null) was opened with, and so already proven. */
export const sameKey = (current, key) => Boolean(current && !current.closing && current.keyTag === keyTag(key));

/**
 * The session for a guest signing in on this browser with a key already proven to work: the browser's `current`
 * session when it is on the same key, else a new one. A different key is a different person, so `current` is wiped.
 */
export async function signIn(current, key) {
  if (sameKey(current, key)) return current;
  if (current) await wipe(current, "another key signed in");
  return openGuest(key);
}

/** Any request from the session: it is in use, so a leave beacon sent before it no longer counts. */
export function touch(session) {
  session.lastSeen = Date.now();
  session.leavingAt = null;
}

/** The tab hid for good (closed, reloaded, or went to another page): wipe it unless it speaks up within the grace. */
export function leaving(session) {
  session.leavingAt = Date.now() + GRACE_MS;
}

const hasJob = (session) => [...session.work].some(({ job }) => job);
const jobsRunning = () => [...guests.values()].reduce((count, { work }) => count + [...work].filter(({ job }) => job).length, 0);

/**
 * Start a piece of `principal`'s work. Synchronous, so a check and its claim cannot interleave with another request's:
 * throws 401 session_gone once the session is closing, and for a job (job: true) 429 when the server's job slots are
 * taken. Returns the session's `signal` and `end(task)`, which the caller passes the work's promise (or nothing, if it
 * gave up) and which returns it. The owner's work runs as is.
 */
export function begin(principal, { job = false } = {}) {
  if (principal.kind !== "guest") return { signal: undefined, end: (task) => task };
  const { session } = principal;
  if (session.closing) throw gone();
  if (job && jobsRunning() >= SERVER_LIMITS.jobs) {
    throw httpError(429, "Sidekick is busy making other guests' books. Try again in a few minutes.");
  }
  let release;
  const entry = { job, done: new Promise((resolve) => { release = resolve; }) };
  session.work.add(entry);
  return {
    signal: session.controller.signal,
    end(task) {
      Promise.resolve(task).catch(() => {}).finally(() => {
        session.work.delete(entry);
        release();
      });
      return task;
    },
  };
}

/** Run a request's disk write `work(signal)` as the session's work: refused once it is closing, waited for by its wipe. */
export function within(principal, work) {
  const { signal, end } = begin(principal);
  return end((async () => work(signal))());
}

/** 401 session_gone for a guest whose session started closing while this request's body arrived. */
export function stillOpen(req, _res, next) {
  next(req.principal?.session?.closing ? gone() : undefined);
}

/**
 * End a session and remove everything it made. New requests and new work get 401 at once; every provider call it has
 * in flight is aborted; its jobs and writes are waited for, so nothing writes after its folder is gone. Idempotent.
 */
export function wipe(session, why) {
  session.closing ??= (async () => {
    guests.delete(session.token);
    session.controller.abort();
    while (session.work.size) await Promise.all([...session.work].map(({ done }) => done));
    const books = forgetGuest(session.id);
    await rm(guestDir(session.id), { recursive: true, force: true });
    console.log(`Guest ${session.id} wiped (${why}): ${books} book${books === 1 ? "" : "s"} removed.`);
  })().catch((error) => console.error(`Guest ${session.id} could not be wiped.`, error.message));
  return session.closing;
}

setInterval(() => {
  const now = Date.now();
  for (const session of guests.values()) {
    if (session.leavingAt && now >= session.leavingAt) void wipe(session, "left");
    else if (now - session.lastSeen > (hasJob(session) ? IDLE_JOB_MS : IDLE_MS)) void wipe(session, "silent");
  }
}, SWEEP_MS).unref();

function today() {
  const day = new Date().toISOString().slice(0, 10);
  if (daily.day !== day) Object.assign(daily, { day, keys: new Map(), all: nothing() });
  return daily;
}

const KEY_FULL = {
  books: `This key has made ${GUEST_LIMITS.books} books today.`,
  narrateChars: "This key has used today's narration.",
  uploadBytes: "This key has uploaded as much as it can today.",
  videos: `This key can upload ${GUEST_LIMITS.videos} videos a day.`,
  scribeSeconds: "This key has transcribed as much video sound as it can today.",
};
const DAY_FULL = {
  books: "Guests have made all the books Sidekick can make today.",
  narrateChars: "Guests have used all of today's narration.",
  uploadBytes: "Guests have uploaded all Sidekick can take today.",
  videos: "Guests have uploaded all the videos Sidekick can take today.",
  scribeSeconds: "Guests have transcribed all the video sound Sidekick can take today.",
};

/**
 * How much of a video's sound `principal` may send to Scribe (the owner's ElevenLabs key): nothing to say for the
 * owner; for a guest, the first `maxSeconds` of each video, each second charged to the key's daily Scribe time.
 */
export function videoAudio(principal) {
  if (principal.kind !== "guest") return undefined;
  return { maxSeconds: GUEST_LIMITS.videoAudioSeconds, charge: (seconds) => spend(principal, "scribeSeconds", seconds) };
}

/**
 * Charge a guest's key for `amount` of `kind` ("books", "narrateChars", "uploadBytes", "videos", "scribeSeconds") today, or throw 429
 * and charge nothing. A key's spend outlives its sessions, so signing in again does not reset it. The owner is never
 * charged.
 */
export function spend(principal, kind, amount = 1) {
  if (principal.kind !== "guest") return;
  const { keys, all } = today();
  const { keyTag: tag } = principal.session;
  if (!keys.has(tag)) keys.set(tag, nothing());
  const used = keys.get(tag);
  if (used[kind] + amount > GUEST_LIMITS[kind]) throw httpError(429, KEY_FULL[kind]);
  if (all[kind] + amount > DAY_LIMITS[kind]) throw httpError(429, DAY_FULL[kind]);
  used[kind] += amount;
  all[kind] += amount;
}
