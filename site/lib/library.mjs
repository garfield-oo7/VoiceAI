export const MAX_JPEG_BYTES = 1_000_000;
const JPEG_PREFIX = "data:image/jpeg;base64,";
const MAX_BASE64_LENGTH = Math.ceil(MAX_JPEG_BYTES / 3) * 4;
export const LIBRARY_BODY_LIMIT = MAX_BASE64_LENGTH + 80_000;
export const LIBRARY_PAGE_SIZE = 40;
export const LIBRARY_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/** @typedef {{ id: string, createdAt: string, source: "phone" | "xiao" | "screen", kind: "look" | "memory", label?: string | null, caption?: string | null, prompt?: string | null }} LibraryRecord */

/** @param {unknown} body */
export function parseLibraryUpload(body) {
  if (!body || typeof body !== "object" || !("image" in body) || !("kind" in body) || !("source" in body)) {
    return { error: "Image, kind, and source are required.", status: 400 };
  }
  const { image, kind, source } = body;
  if ((kind !== "look" && kind !== "memory") || (source !== "phone" && source !== "xiao" && source !== "screen")) {
    return { error: "Invalid image kind or source.", status: 400 };
  }
  const invalidJpeg = { error: "A valid JPEG data URL is required.", status: 400 };
  if (typeof image !== "string" || !image.startsWith(JPEG_PREFIX)) return invalidJpeg;
  const encoded = image.slice(JPEG_PREFIX.length);
  const tooLarge = { error: "JPEG must be at most 1 MB.", status: 413 };
  if (encoded.length > MAX_BASE64_LENGTH) return tooLarge;
  if (encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return invalidJpeg;
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  if (bytes.length > MAX_JPEG_BYTES) return tooLarge;
  if (bytes.length < 5 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 ||
      bytes.at(-2) !== 255 || bytes.at(-1) !== 217) return invalidJpeg;

  /** @type {LibraryRecord} */
  const record = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    source,
    kind,
  };
  const textFields = /** @type {const} */ (["label", "caption", "prompt"]);
  for (const key of textFields) {
    const value = Reflect.get(body, key);
    if (typeof value === "string" && value.trim()) record[key] = value.trim().slice(0, 4_000);
  }
  return { record, bytes };
}

/** @param {string | null} value */
export function parseLibraryCursor(value) {
  if (!value) return null;
  const [createdAt, id, extra] = value.split(",");
  if (extra !== undefined || !LIBRARY_ID.test(id) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)) {
    return null;
  }
  return { createdAt, id };
}

/** @param {LibraryRecord[]} records */
export function libraryPage(records) {
  const firstPage = records.slice(0, LIBRARY_PAGE_SIZE);
  const last = firstPage.at(-1);
  return {
    items: firstPage.map(({ label, caption, prompt, ...record }) => ({
      ...record,
      ...(label && { label }),
      ...(caption && { caption }),
      ...(prompt && { prompt }),
      url: "/library/" + record.id + ".jpg",
    })),
    nextCursor: last && records.length > LIBRARY_PAGE_SIZE ? last.createdAt + "," + last.id : null,
  };
}
