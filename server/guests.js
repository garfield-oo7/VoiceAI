import { createHash, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { GUESTS_DIR, forgetGuest, guestDir } from "./book/store.js";

// Guest sessions: RAM only, so a restart ends them all, and every guest folder goes with them.
await rm(GUESTS_DIR, { recursive: true, force: true });

/** What one guest session may spend of the owner's ElevenLabs key and this server's disk. */
export const GUEST_LIMITS = Object.freeze({
  books: 2, narrateChars: 6000, fileBytes: 40 * 1024 * 1024, uploadBytes: 150 * 1024 * 1024, videos: 3,
});
/** Across every guest: books per key per day, books per day, book jobs at once, live sessions. */
const SERVER_LIMITS = Object.freeze({ keyBooks: 2, books: 20, jobs: 2, sessions: 25 });
/** After the tab says it is leaving, this long for a reload or another tab to speak up. */
const GRACE_MS = 45_000;
/** With no beacon (a crash, a pocketed phone), this much silence ends the session; longer while its book is made. */
const IDLE_MS = 5 * 60_000;
const IDLE_JOB_MS = 15 * 60_000;
const SWEEP_MS = 30_000;
const SALT = randomBytes(16);

/**
 * GuestSession { id, token, lastSeen, leavingAt, keyTag, spend: { books, narrateChars, uploadBytes, videos },
 * jobs: Set<{ controller, task }>, closing }. `token` is the sk_guest cookie; `id` names the folder and the books.
 */
const guests = new Map();
/** Books started per key tag and in all, for `day`. */
const daily = { day: "", keys: new Map(), books: 0 };

const httpError = (status, message) => Object.assign(new Error(message), { status });

export const keyTag = (key) => createHash("sha256").update(SALT).update(key).digest("hex").slice(0, 16);

export function findGuest(token) {
  return typeof token === "string" ? guests.get(token) ?? null : null;
}

/** A new session for a key already proven to work. Throws 503 when the server holds as many as it takes. */
export function openGuest(key) {
  if (guests.size >= SERVER_LIMITS.sessions) throw httpError(503, "Sidekick has too many guests right now. Try again in a few minutes.");
  const session = {
    id: randomBytes(8).toString("hex"), token: randomBytes(16).toString("base64url"), lastSeen: Date.now(),
    leavingAt: null, keyTag: keyTag(key), spend: { books: 0, narrateChars: 0, uploadBytes: 0, videos: 0 },
    jobs: new Set(), closing: null,
  };
  guests.set(session.token, session);
  console.log(`Guest ${session.id} joined (${guests.size} live).`);
  return session;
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

/**
 * End a session and remove everything it made. New requests get 401 at once; its jobs are stopped and waited for, so
 * no step writes after its folder is gone. Idempotent.
 */
export function wipe(session, why) {
  session.closing ??= (async () => {
    guests.delete(session.token);
    for (const { controller } of session.jobs) controller.abort();
    await Promise.allSettled([...session.jobs].map(({ task }) => task));
    await rm(guestDir(session.id), { recursive: true, force: true });
    const books = forgetGuest(session.id);
    console.log(`Guest ${session.id} wiped (${why}): ${books} book${books === 1 ? "" : "s"} removed.`);
  })().catch((error) => console.error(`Guest ${session.id} could not be wiped.`, error.message));
  return session.closing;
}

setInterval(() => {
  const now = Date.now();
  for (const session of guests.values()) {
    if (session.leavingAt && now >= session.leavingAt) void wipe(session, "left");
    else if (now - session.lastSeen > (session.jobs.size ? IDLE_JOB_MS : IDLE_MS)) void wipe(session, "silent");
  }
}, SWEEP_MS).unref();

function today() {
  const day = new Date().toISOString().slice(0, 10);
  if (daily.day !== day) Object.assign(daily, { day, keys: new Map(), books: 0 });
  return daily;
}

/**
 * Charge a guest for `amount` of `kind` ("books", "narrateChars", "uploadBytes", "videos"), or throw 429 and charge
 * nothing. The owner is never charged.
 */
export function spend(principal, kind, amount = 1) {
  if (principal.kind !== "guest") return;
  const { session } = principal;
  if (session.spend[kind] + amount > GUEST_LIMITS[kind]) {
    throw httpError(429, {
      books: `A guest session can make ${GUEST_LIMITS.books} books.`,
      narrateChars: "This guest session has used its narration.",
      uploadBytes: "This guest session has uploaded as much as it can.",
      videos: `A guest session can upload ${GUEST_LIMITS.videos} videos.`,
    }[kind]);
  }
  if (kind === "books") {
    const counts = today();
    if ((counts.keys.get(session.keyTag) ?? 0) >= SERVER_LIMITS.keyBooks) throw httpError(429, `This key has made ${SERVER_LIMITS.keyBooks} books today.`);
    if (counts.books >= SERVER_LIMITS.books) throw httpError(429, "Guests have made all the books Sidekick can make today.");
    if ([...guests.values()].reduce((sum, { jobs }) => sum + jobs.size, 0) >= SERVER_LIMITS.jobs) {
      throw httpError(429, "Sidekick is busy making other guests' books. Try again in a few minutes.");
    }
    counts.keys.set(session.keyTag, (counts.keys.get(session.keyTag) ?? 0) + 1);
    counts.books++;
  }
  session.spend[kind] += amount;
}

/**
 * Run background work (a book or a reel) for `principal`. A guest's gets a signal that their wipe aborts, and the wipe
 * waits for it. `work(signal)` returns the run's promise.
 */
export function track(principal, work) {
  if (principal.kind !== "guest") return work(undefined);
  const { session } = principal;
  const entry = { controller: new AbortController(), task: null };
  entry.task = Promise.resolve(work(entry.controller.signal)).finally(() => session.jobs.delete(entry));
  session.jobs.add(entry);
  return entry.task;
}
