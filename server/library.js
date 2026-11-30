import express from "express";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePrincipal } from "./auth.js";
import { guestDir } from "./book/store.js";
import { spend, within } from "./guests.js";
import {
  LIBRARY_BODY_LIMIT, LIBRARY_ID, LIBRARY_PAGE_SIZE, libraryPage, parseLibraryCursor, parseLibraryUpload,
} from "../site/lib/library.mjs";

/**
 * The shared Library: what the owner shared, open to anyone. A guest's shares go to their own folder instead, seen
 * only by that guest (with the shared ones) and wiped with their session. A record is public only with `shared: true`,
 * which every share since manual sharing carries; older records stay the owner's.
 */
const PUBLIC = fileURLToPath(new URL("../data/library/", import.meta.url));
const library = express.Router();
let pendingWrite = Promise.resolve();

const directoryOf = (principal) => (principal.kind === "guest" ? join(guestDir(principal.id), "library") : PUBLIC);
/** The folders `principal` may read, their own first. */
const readable = (principal) => (principal?.kind === "guest" ? [directoryOf(principal), PUBLIC] : [PUBLIC]);

async function readIndex(directory) {
  const index = join(directory, "index.json");
  try {
    return JSON.parse(await readFile(index, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function storeImage(directory, record, bytes) {
  await mkdir(directory, { recursive: true });
  const index = join(directory, "index.json");
  const records = await readIndex(directory);
  const jpeg = join(directory, record.id + ".jpg");
  const stagedIndex = index + ".tmp";
  await writeFile(jpeg, bytes);
  try {
    records.push(record);
    records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    await writeFile(stagedIndex, JSON.stringify(records));
    await rename(stagedIndex, index);
  } catch (error) {
    await Promise.allSettled([rm(jpeg, { force: true }), rm(stagedIndex, { force: true })]);
    throw error;
  }
}

/** What `principal` may see of `directory`'s records: all of their own folder, and of the public one what was shared. */
async function visible(directory, principal) {
  const records = await readIndex(directory);
  return directory === PUBLIC && principal?.kind !== "owner" ? records.filter(({ shared }) => shared === true) : records;
}

library.post("/", requirePrincipal, express.json({ limit: LIBRARY_BODY_LIMIT }), async (req, res) => {
  if (!req.is("application/json")) return res.status(415).json({ error: "Content-Type must be application/json." });
  const upload = parseLibraryUpload(req.body);
  if (!upload.record) return res.status(upload.status).json({ error: upload.error });
  const directory = directoryOf(req.principal);
  const record = { ...upload.record, shared: true };
  await within(req.principal, () => {
    spend(req.principal, "uploadBytes", upload.bytes.length);
    const write = pendingWrite.then(() => storeImage(directory, record, upload.bytes));
    pendingWrite = write.catch(() => {});
    return write;
  });
  res.status(201).json({ id: record.id });
});

library.get("/", async (req, res) => {
  const token = req.query.cursor;
  const cursor = typeof token === "string" ? parseLibraryCursor(token) : null;
  if (token !== undefined && token !== "" && !cursor) return res.status(400).json({ error: "Invalid library cursor." });
  const records = (await Promise.all(readable(req.principal).map((directory) => visible(directory, req.principal)))).flat()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const after = cursor ? records.filter(({ createdAt, id }) =>
    createdAt < cursor.createdAt || (createdAt === cursor.createdAt && id < cursor.id)) : records;
  res.set("Cache-Control", "no-store").json(libraryPage(after.slice(0, LIBRARY_PAGE_SIZE + 1)));
});

library.get("/:id.jpg", async (req, res) => {
  if (!LIBRARY_ID.test(req.params.id)) return res.sendStatus(404);
  for (const directory of readable(req.principal)) {
    if (!(await visible(directory, req.principal)).some(({ id }) => id === req.params.id)) continue;
    try {
      const bytes = await readFile(join(directory, req.params.id + ".jpg"));
      return res.set("X-Content-Type-Options", "nosniff").type("image/jpeg").end(bytes);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  res.sendStatus(404);
});

library.use((error, _req, res, next) => {
  if (error.type === "entity.too.large") return res.status(413).json({ error: "JPEG must be at most 1 MB." });
  if (error.code === "session_gone" || error.status === 429) return res.status(error.status).json({ error: error.message, code: error.code });
  next(error);
});

export default library;
