import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BOOKS_DIR = fileURLToPath(new URL("../../data/books/", import.meta.url));
/** Everything one guest session keeps on the server, under one folder, so leaving removes it with one rm. */
export const GUESTS_DIR = fileURLToPath(new URL("../../data/guests/", import.meta.url));
export const BOOK_ID = /^[A-Za-z0-9_-]{16}$/;

/** Each step kind belongs to one stage; the job's stage is the first stage that still has a pending step. */
export const STEP_STAGE = {
  research: "research",
  planning: "planning",
  art: "illustrating",
  audio: "narrating",
  ambience: "sound",
  music: "sound",
};
const STAGES = ["research", "planning", "illustrating", "narrating", "sound"];

/** One writer per book: the in-memory job is the truth, and its writes to job.json run in order. */
const books = new Map();

/** Guest books: book id → the guest's id, or null once that guest was wiped. Any other id is the owner's. */
const guestBooks = new Map();

export const guestDir = (gid) => path.join(GUESTS_DIR, gid);

/** Whose book this is: "owner", a guest's id, or null for a wiped guest's. */
const ownerOf = (id) => (guestBooks.has(id) ? guestBooks.get(id) : "owner");

/** A wiped guest's book has no folder: a late step that asks for one throws instead of writing into the owner's. */
export function bookDir(id) {
  const owner = ownerOf(id);
  if (!owner) throw new Error(`Book ${id} was removed.`);
  return owner === "owner" ? path.join(BOOKS_DIR, id) : path.join(guestDir(owner), "books", id);
}
export const mediaUrl = (id, file) => `/api/books/${id}/media/${file}`;

async function save(job) {
  const file = path.join(bookDir(job.id), "job.json");
  await writeFile(`${file}.tmp`, JSON.stringify(job));
  await rename(`${file}.tmp`, file);
}

/** A new draft for `principal`: the owner's under data/books, a guest's under that guest's folder. */
export async function createBook(principal) {
  const id = randomBytes(12).toString("base64url");
  if (principal.kind === "guest") guestBooks.set(id, principal.id);
  await mkdir(path.join(bookDir(id), "assets"), { recursive: true });
  await mkdir(path.join(bookDir(id), "media"), { recursive: true });
  const job = {
    id, createdAt: new Date().toISOString(), status: "draft", error: null, nextAsset: 1,
    assets: [], look: null, brief: null, research: null, book: null, steps: [],
  };
  await save(job);
  books.set(id, Promise.resolve({ job, chain: Promise.resolve() }));
  return job;
}

async function load(id) {
  try {
    return { job: JSON.parse(await readFile(path.join(bookDir(id), "job.json"), "utf8")), chain: Promise.resolve() };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** The job, for the job and reel runners, whoever made it. Routes use getJob, which checks the caller. */
export async function loadJob(id) {
  if (!BOOK_ID.test(id) || !ownerOf(id)) return null;
  if (!books.has(id)) {
    const loading = load(id);
    books.set(id, loading);
    loading.then((entry) => entry || books.delete(id), () => books.delete(id));
  }
  return (await books.get(id))?.job ?? null;
}

/** The book if `principal` made it, else null: someone else's book is "not found", never "forbidden". */
export async function getJob(id, principal) {
  return typeof id === "string" && principal && ownerOf(id) === principal.id ? loadJob(id) : null;
}

/**
 * Drop a wiped guest's books from memory. They stay known as removed, so their ids never fall back to the owner's
 * folder. Returns how many there were.
 */
export function forgetGuest(gid) {
  let count = 0;
  for (const [id, owner] of guestBooks) {
    if (owner !== gid) continue;
    guestBooks.set(id, null);
    books.delete(id);
    count++;
  }
  return count;
}

/** Apply `change` to the loaded job now, then persist it after any earlier writes. Resolves to `change`'s result. */
export async function update(id, change) {
  const entry = await books.get(id);
  if (!entry) throw new Error(`Book ${id} was removed.`);
  const result = change(entry.job);
  const write = entry.chain.then(() => save(entry.job));
  entry.chain = write.catch((error) => console.error(`Could not save book ${id}.`, error.message));
  await write;
  return result;
}

export function step(kind, target = null) {
  return { kind, target, state: "pending", error: null, ms: null };
}

export function publicStatus(job) {
  const open = job.steps.filter(({ state }) => state === "pending");
  const stage = job.status === "making"
    ? STAGES.find((name) => open.some(({ kind }) => STEP_STAGE[kind] === name)) ?? null
    : null;
  return {
    id: job.id,
    status: job.status,
    stage,
    error: job.error,
    look: job.look,
    brief: job.brief,
    book: job.book,
    progress: { done: job.steps.length - open.length, total: job.steps.length },
    assets: job.assets.map(({ id, type, name, takenAt, gps, frames, transcript, text }) => ({ id, type, name, takenAt, gps, frames, transcript, text })),
    reel: job.reel ? { status: job.reel.status, url: job.reel.url, error: job.reel.error, progress: job.reel.progress } : null,
    failures: job.steps.filter(({ state }) => state === "failed").map(({ kind, target, error }) => ({ kind, target, error })),
  };
}
