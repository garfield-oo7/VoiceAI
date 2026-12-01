import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { readExif } from "./exif.js";
import { elevenLabsSlot } from "./media.js";

export const FFMPEG = existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : "ffmpeg";
const FFPROBE = existsSync("/opt/homebrew/bin/ffprobe") ? "/opt/homebrew/bin/ffprobe" : "ffprobe";
const SIPS = "/usr/bin/sips";
const STT_URL = "https://api.elevenlabs.io/v1/speech-to-text";
const KEEP_JPEG_BYTES = 4 * 1024 * 1024;
const FULL_EDGE = 1600;
const SMALL_EDGE = 768;
const MAX_FRAMES = 6;
const STORY_CHARS = 200_000;
const SENTENCE_END = /[.!?。！？…]["'”’)]*$/;
/** The soundtrack goes to Scribe as 16 kHz mono 16-bit WAV: this many bytes a second, after its 44-byte header. */
const WAV_RATE = 16_000 * 2;
const WAV_HEADER = 44;

/** What each accepted upload type becomes. */
export const UPLOAD_TYPES = {
  "image/jpeg": { type: "photo", ext: "jpg" },
  "image/png": { type: "photo", ext: "png" },
  "image/webp": { type: "photo", ext: "webp" },
  "image/heic": { type: "photo", ext: "heic" },
  "image/heif": { type: "photo", ext: "heif" },
  "video/mp4": { type: "video", ext: "mp4" },
  "video/quicktime": { type: "video", ext: "mov" },
  "video/webm": { type: "video", ext: "webm" },
  "video/x-m4v": { type: "video", ext: "m4v" },
  "text/plain": { type: "story", ext: "txt" },
  "text/markdown": { type: "story", ext: "txt" },
  "application/pdf": { type: "story", ext: "pdf" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { type: "story", ext: "docx" },
};

export function run(bin, args, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${path.basename(bin)} failed: ${stderr.toString().trim().split("\n").at(-1) || error.message}`));
      else resolve(stdout);
    });
  });
}

const fit = (edge) => `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`;

/** Write `<base>.jpg` (at most 1600 px) and `<base>-sm.jpg` (768 px, for model input) from one image or video frame. */
async function writeJpegs(input, base, { seek, full = true } = {}) {
  const args = ["-v", "error", "-y", ...(seek === undefined ? [] : ["-ss", seek.toFixed(2)]), "-i", input];
  for (const [edge, out] of full ? [[FULL_EDGE, `${base}.jpg`], [SMALL_EDGE, `${base}-sm.jpg`]] : [[SMALL_EDGE, `${base}-sm.jpg`]]) {
    args.push("-map", "0:v:0", "-frames:v", "1", "-vf", fit(edge), "-q:v", "3", out);
  }
  await run(FFMPEG, args);
}

export async function probe(file) {
  const { format, streams = [] } = JSON.parse(await run(FFPROBE, [
    "-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", file,
  ]));
  return { duration: Number(format?.duration) || 0, hasAudio: streams.some(({ codec_type }) => codec_type === "audio") };
}

function sentenceStarts(words) {
  const spoken = words.filter(({ type }) => type === "word");
  return spoken.filter((word, i) => i === 0 || SENTENCE_END.test(spoken[i - 1].text) || spoken[i - 1].speaker !== word.speaker);
}

/** Evenly spaced frame times, each snapped to a nearby sentence start when someone is speaking. */
export function frameTimes(duration, words) {
  const count = Math.max(1, Math.min(MAX_FRAMES, Math.floor(duration / 1.5)));
  const slot = duration / count;
  const starts = sentenceStarts(words).map(({ start }) => start);
  const used = new Set();
  return Array.from({ length: count }, (_, i) => {
    const target = slot * (i + 0.5);
    const near = starts
      .filter((start) => !used.has(start) && Math.abs(start - target) <= slot / 2)
      .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
    if (near !== undefined) used.add(near);
    return Math.max(0, Math.min(near ?? target, duration - 0.1));
  });
}

/** Transcript lines such as "[2.4 s, speaker_1] Look, a dolphin!" for model input. */
export function transcriptLines({ words }) {
  const starts = new Set(sentenceStarts(words));
  const lines = [];
  for (const word of words) {
    if (starts.has(word) || !lines.length) lines.push({ start: word.start, speaker: word.speaker, words: [] });
    lines.at(-1).words.push(word.text);
  }
  return lines.map(({ start, speaker, words }) => `[${start.toFixed(1)} s${speaker ? `, ${speaker}` : ""}] ${words.join(" ")}`).join("\n");
}

async function transcribe(wav, env) {
  const apiKey = env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY not set");
  const form = new FormData();
  form.set("model_id", "scribe_v3");
  form.set("diarize", "true");
  form.set("tag_audio_events", "true");
  form.set("timestamps_granularity", "word");
  form.set("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
  // Sent as bytes, not a streamed FormData: Node 26's fetch crashes the process (ERR_INVALID_STATE, uncaught) when a
  // FormData request starts on a signal that is already aborted, as a closed guest session's is.
  const packed = new Response(form);
  const bytes = Buffer.from(await packed.arrayBuffer());
  const response = await elevenLabsSlot(() => fetch(STT_URL, {
    method: "POST", headers: { "xi-api-key": apiKey, "Content-Type": packed.headers.get("Content-Type") }, body: bytes,
    signal: AbortSignal.any([AbortSignal.timeout(180_000), ...(env.signal ? [env.signal] : [])]),
  }));
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Scribe returned HTTP ${response.status}`);
  }
  const body = await response.json();
  const words = (body.words ?? [])
    .filter(({ type }) => type !== "spacing")
    .map(({ text, start, end, type, speaker_id }) => ({ text, start, end, type, speaker: speaker_id ?? null }));
  return words.some(({ type }) => type === "word") ? { text: body.text.trim(), words } : null;
}

/** HEIC and HEIF become JPEG (Exif kept) through macOS sips, the only HEIC decoder this Mac is sure to have. */
async function heicToJpeg(base, bytes, ext) {
  if (!existsSync(SIPS)) throw new Error("HEIC photos need macOS sips");
  const upload = `${base}.upload.${ext}`;
  const converted = `${base}.upload.jpg`;
  await writeFile(upload, bytes);
  try {
    await run(SIPS, ["-s", "format", "jpeg", upload, "--out", converted]);
    return await readFile(converted);
  } finally {
    await Promise.all([rm(upload, { force: true }), rm(converted, { force: true })]);
  }
}

/** Store a photo as JPEGs. Returns its Exif time and place, read from the original bytes before any re-encode drops them. */
async function ingestPhoto(dir, id, original, { ext }) {
  const base = path.join(dir, id);
  const bytes = ext === "heic" || ext === "heif" ? await heicToJpeg(base, original, ext) : original;
  const { takenAt, gps } = readExif(bytes);
  const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (isJpeg && bytes.length <= KEEP_JPEG_BYTES) {
    await writeFile(`${base}.jpg`, bytes);
    await writeJpegs(`${base}.jpg`, base, { full: false });
  } else {
    const upload = `${base}.upload.${ext}`;
    await writeFile(upload, bytes);
    try {
      await writeJpegs(upload, base);
    } finally {
      await rm(upload, { force: true });
    }
  }
  return { file: `${id}.jpg`, frames: [id], takenAt, gps };
}

/**
 * A video's soundtrack as WAV for Scribe: all of it, or with `audio` (a guest's, see guests.js videoAudio) only the
 * first `audio.maxSeconds`, charged by the length actually extracted, since a forged container can misstate its
 * duration. Throws (and sends nothing) when the charge is refused.
 */
async function soundtrack(source, audio) {
  const limit = audio ? ["-t", String(audio.maxSeconds)] : [];
  const wav = await run(FFMPEG, ["-v", "error", "-i", source, ...limit, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"]);
  audio?.charge(Math.ceil(Math.max(0, wav.length - WAV_HEADER) / WAV_RATE));
  return wav;
}

async function ingestVideo(dir, id, bytes, { ext }, env, audio) {
  const file = `${id}.${ext}`;
  const source = path.join(dir, file);
  await writeFile(source, bytes);
  const { duration, hasAudio } = await probe(source);
  let transcript = null;
  env.signal?.throwIfAborted();
  if (hasAudio) {
    // A video whose sound cannot be transcribed (Scribe failed, or a guest's Scribe time is used up) keeps its frames.
    try {
      transcript = await transcribe(await soundtrack(source, audio), env);
    } catch (error) {
      console.error(`Could not transcribe ${id}.`, error.message);
    }
  }
  const times = frameTimes(duration, transcript?.words ?? []);
  const frames = [];
  for (const [i, seek] of times.entries()) {
    env.signal?.throwIfAborted();
    const frame = `${id}f${i + 1}`;
    await writeJpegs(source, path.join(dir, frame), { seek });
    frames.push(frame);
  }
  return { file, duration, frames, frameAt: times, transcript };
}

// A PDF or DOCX that doesn't start like one is rejected here, so the chip shows the error instead of the look failing later.
const STORY_MAGIC = { pdf: "%PDF-", docx: "PK\x03\x04" };

async function ingestStory(dir, id, bytes, { ext }) {
  const file = `${id}.${ext}`;
  const magic = STORY_MAGIC[ext];
  if (magic && bytes.subarray(0, magic.length).toString("latin1") !== magic) throw new Error(`Not a ${ext} file`);
  if (ext !== "txt") {
    await writeFile(path.join(dir, file), bytes);
    return { file, frames: [] };
  }
  const text = bytes.toString("utf8").replace(/^﻿/, "").trim().slice(0, STORY_CHARS);
  await writeFile(path.join(dir, file), text);
  return { file, frames: [], text };
}

const INGEST = { photo: ingestPhoto, video: ingestVideo, story: ingestStory };

/** Every file one stored asset owns under its book's assets folder: the upload itself and each frame's two JPEGs. */
export function assetFiles({ file, frames }) {
  return [...new Set([file, ...frames.flatMap((frame) => [`${frame}.jpg`, `${frame}-sm.jpg`])])].filter(Boolean);
}

/**
 * Store one upload under `dir` and return its Asset (plus `file`, `mime` and video timing). The photo's Exif wins over
 * the upload headers, which carry only the file date and an optional place. `audio` limits a video's transcribed sound.
 */
export async function ingest(dir, id, bytes, { mime, name, takenAt, gps }, env, audio) {
  const kind = UPLOAD_TYPES[mime];
  const stored = await INGEST[kind.type](dir, id, bytes, kind, env, audio);
  return {
    id, type: kind.type, name, frames: [], transcript: null, text: null, mime, ...stored,
    takenAt: stored.takenAt ?? takenAt ?? null, dateFrom: stored.takenAt ? "exif" : takenAt ? "file" : null, gps: stored.gps ?? gps ?? null,
  };
}
