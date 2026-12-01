import express, { Router } from "express";
import { rm } from "node:fs/promises";
import path from "node:path";
import { look, parseBrief } from "./book/brief.js";
import { UPLOAD_TYPES, assetFiles, ingest } from "./book/ingest.js";
import { initialSteps, isRunning, start } from "./book/job.js";
import { isReelRunning, startReel } from "./book/reel.js";
import { BOOK_ID, bookDir, createBook, getJob, publicStatus, update } from "./book/store.js";
import { GUEST_LIMITS, begin, spend, videoAudio, within } from "./guests.js";

const UPLOAD_LIMIT = "200mb";
const MESSAGE_LENGTH = 2000;
const FILE_NAME = /^[A-Za-z0-9_-]{1,40}\.(jpg|png|mp3|mp4|mov|webm|m4v|txt|pdf|docx)$/;
const FOLDERS = new Set(["assets", "media"]);

const router = Router();

function badRequest(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

/** The caller's book as req.job. Anyone else's is 404, the same as no book. */
async function withBook(req, res, next) {
  const job = await getJob(req.params.id, req.principal);
  if (!job) return res.status(404).json({ error: "No such book." });
  req.job = job;
  next();
}

function draftOnly(req, _res, next) {
  next(req.job.status === "draft" ? undefined : badRequest("This book is already being made.", 409));
}

function uploadMeta(req) {
  const mime = req.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (!UPLOAD_TYPES[mime]) throw badRequest("Upload a JPEG, PNG, video, text, PDF or DOCX file.", 415);
  let name = req.get("X-File-Name") ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {}
  const takenAt = req.get("X-Taken-At") ? new Date(req.get("X-Taken-At")) : null;
  const [lat, lon] = (req.get("X-GPS") ?? "").split(",").map((part) => (part.trim() ? Number(part) : NaN));
  return {
    mime,
    name: name.trim().slice(0, 200) || "upload",
    takenAt: takenAt && !Number.isNaN(takenAt.getTime()) ? takenAt.toISOString() : null,
    gps: Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null,
  };
}

router.post("/", async (req, res) => {
  const { id } = await within(req.principal, () => createBook(req.principal));
  res.status(201).json({ id });
});

router.get("/:id", withBook, (req, res) => {
  // The owner's job left "making" by a server restart picks up where it stopped. Guests' books end with the server.
  if (req.principal.kind === "owner") {
    if (req.job.status === "making" && !isRunning(req.job.id)) start(req.job.id, { env: req.principal.env });
    if (req.job.reel?.status === "making" && !isReelRunning(req.job.id)) startReel(req.job.id);
  }
  res.set("Cache-Control", "no-store").json(publicStatus(req.job));
});

/**
 * Read the upload headers, and charge a guest for the upload before its bytes are read. The body is read as sent
 * (never inflated), so its Content-Length is its size on disk.
 */
function readUploadMeta(req, _res, next) {
  req.meta = uploadMeta(req);
  if (req.principal.kind === "guest") {
    const size = Number(req.get("Content-Length"));
    if (!Number.isSafeInteger(size)) throw badRequest("Send the upload's size.", 411);
    if (size > GUEST_LIMITS.fileBytes) throw badRequest(`A guest upload can be at most ${GUEST_LIMITS.fileBytes / 1024 / 1024} MB.`, 413);
    // A video's soundtrack goes to Scribe, on the owner's ElevenLabs key.
    if (UPLOAD_TYPES[req.meta.mime].type === "video") spend(req.principal, "videos");
    spend(req.principal, "uploadBytes", size);
  }
  next();
}

const readUpload = express.raw({ type: () => true, limit: UPLOAD_LIMIT, inflate: false });

router.post("/:id/assets", withBook, draftOnly, readUploadMeta, readUpload, async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest("The upload is empty.");
  const { id } = req.job;
  const assetId = await within(req.principal, async () => {
    const assetId = await update(id, (job) => `a${job.nextAsset++}`);
    let asset;
    try {
      asset = await ingest(path.join(bookDir(id), "assets"), assetId, req.body, req.meta, req.principal.env, videoAudio(req.principal));
    } catch (error) {
      console.error(`Book ${id} could not store ${assetId}.`, error.message);
      throw badRequest("Could not read that file.", 422);
    }
    await update(id, (job) => {
      job.assets.push(asset);
      job.assets.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
    });
    return assetId;
  });
  // A chip removed after its bytes arrived drops the connection; its asset must not stay in the book. Checked after
  // the write, with no await before the reply, so a drop at any point up to here is rolled back.
  if (req.socket.destroyed) {
    await removeAsset(id, assetId).catch((error) => console.error(`Book ${id} could not roll back ${assetId}.`, error.message));
    return;
  }
  res.status(201).json({ asset: publicStatus(req.job).assets.find(({ id: known }) => known === assetId) });
});

router.post("/:id/look", withBook, draftOnly, express.json({ limit: "16kb" }), async (req, res) => {
  const { message } = req.body ?? {};
  if (message !== undefined && (typeof message !== "string" || message.length > MESSAGE_LENGTH)) {
    throw badRequest(`The message must be text of at most ${MESSAGE_LENGTH} characters.`);
  }
  const result = await within(req.principal, async () => {
    const dir = path.join(bookDir(req.job.id), "assets");
    let seen;
    let result;
    const gone = () => seen.some((id) => !req.job.assets.some((asset) => asset.id === id));
    // An upload removed while the look ran must not stay in it (or break it), so look again without it.
    do {
      if (!req.job.assets.length) throw badRequest("Upload a photo, video or story first.");
      seen = req.job.assets.map(({ id }) => id);
      try {
        result = await look(req.job, dir, message?.trim(), req.principal.env);
      } catch (error) {
        if (gone()) continue;
        console.error(`Book ${req.job.id} look failed.`, error.message);
        throw badRequest(error.name === "TimeoutError" ? "Taking a look took too long. Try again." : "Could not look at the uploads right now.", 502);
      }
    } while (gone());
    await update(req.job.id, (job) => Object.assign(job, { look: result, lookAssets: seen }));
    return result;
  });
  res.json({ look: result });
});

async function removeFiles(id, asset) {
  const dir = path.join(bookDir(id), "assets");
  await Promise.all(assetFiles(asset).map((file) => rm(path.join(dir, file), { force: true })));
}

/** Take one upload back out of a draft book. A quick look that saw it is dropped, so the interview never mentions it. */
async function removeAsset(id, assetId) {
  const removed = await update(id, (job) => {
    if (job.status !== "draft") throw badRequest("Files can only be removed before the book is made.", 409);
    const asset = job.assets.find((known) => known.id === assetId);
    if (!asset) throw badRequest("No such upload.", 404);
    job.assets = job.assets.filter((known) => known !== asset);
    if (job.lookAssets?.includes(asset.id) || (job.look && !job.lookAssets)) Object.assign(job, { look: null, lookAssets: null });
    return asset;
  });
  await removeFiles(id, removed);
  return removed;
}

router.delete("/:id/assets/:assetId", withBook, async (req, res) => {
  const removed = await removeAsset(req.job.id, req.params.assetId);
  res.json({ removed: removed.id, assets: req.job.assets.length, look: Boolean(req.job.look) });
});

/** Books whose make has been accepted and whose run has not started yet. */
const starting = new Set();

/**
 * Start (or resume) making `principal`'s book from a confirmed brief, on their keys. Idempotent. Throws a 4xx error for
 * bad input or a guest over their budget, who is charged a book for each new plan (a draft or a changed brief). A
 * guest's run, a retry included, holds one of the server's job slots from before the save until it settles.
 */
export async function makeBook(id, value, principal) {
  const job = await getJob(id, principal);
  if (!job) throw badRequest("No such book.", 404);
  // No brief: make again from the saved one (the reader's Try again on a book with failed parts).
  const brief = value === undefined && job.brief ? job.brief : parseBrief(value);
  if (job.status === "ready" && !job.steps.some((item) => item.state === "failed")) return "ready";
  // From here to start() is one make: a second request for the book meanwhile joins it, so it charges nothing.
  if (starting.has(job.id) || (job.status === "making" && isRunning(job.id))) return "making";
  if (!job.assets.length && !brief.story) throw badRequest("Upload a photo, video or story first.");
  const fresh = job.status === "draft" || JSON.stringify(job.brief) !== JSON.stringify(brief);
  const run = begin(principal, { job: true });
  starting.add(job.id);
  try {
    if (fresh) spend(principal, "books");
    await update(job.id, (saved) => {
      if (fresh) Object.assign(saved, { brief, research: null, book: null, steps: initialSteps(brief) });
      for (const item of saved.steps) if (item.state === "failed") item.state = "pending";
      Object.assign(saved, { status: "making", error: null, reel: null });
    });
  } catch (error) {
    run.end();
    throw error;
  } finally {
    starting.delete(job.id);
  }
  void run.end(start(job.id, { env: principal.env, signal: run.signal }));
  return "making";
}

router.post("/:id/make", express.json({ limit: "64kb" }), async (req, res) => {
  const status = await makeBook(req.params.id, req.body?.brief, req.principal);
  res.status(status === "ready" ? 200 : 202).json({ status });
});

/** Render the ready book as a narrated vertical video. Idempotent: a reel already made or being made is left alone. */
router.post("/:id/reel", withBook, (req, res) => {
  const { job } = req;
  if (job.status !== "ready" || !job.book?.pages?.length) throw badRequest("The book has to be finished first.", 409);
  if (job.reel?.status !== "ready" && !isReelRunning(job.id)) {
    const run = begin(req.principal, { job: true });
    void run.end(startReel(job.id, run.signal));
  }
  res.status(job.reel?.status === "ready" ? 200 : 202).json({ status: job.reel?.status === "ready" ? "ready" : "making" });
});

router.get("/:id/:folder/:file", async (req, res, next) => {
  const { id, folder, file } = req.params;
  if (!FOLDERS.has(folder) || !FILE_NAME.test(file) || !BOOK_ID.test(id)) return next();
  if (!await getJob(id, req.principal)) return res.status(404).json({ error: "Not found." });
  res.sendFile(file, { root: path.join(bookDir(id), folder) }, (error) => {
    if (error && !res.headersSent) res.status(404).json({ error: "Not found." });
  });
});

router.use((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === "entity.too.large") return res.status(413).json({ error: `Uploads can be at most ${UPLOAD_LIMIT.replace("mb", " MB")}.` });
  if (error.type === "entity.parse.failed") return res.status(400).json({ error: "The request body must be JSON." });
  const status = error.status ?? 500;
  if (status >= 500 && status !== 502) console.error("Books request failed.", error);
  res.status(status).json({ error: status === 500 ? "Server error" : error.message, code: status < 500 ? error.code : undefined });
});

export default router;
