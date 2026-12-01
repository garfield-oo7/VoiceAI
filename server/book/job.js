import { execFile } from "node:child_process";
import { access, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { lookup } from "../lookup.js";
import { ambience, illustrate, limit, music, narratePage, pickVoices } from "./media.js";
import { FFMPEG } from "./ingest.js";
import { planBook } from "./plan.js";
import { bookDir, loadJob, mediaUrl, step, update } from "./store.js";

const ART = { size: "1536x1024", quality: "medium", cover: "gpt-image-2.6-sunburst", page: "gpt-image-2.6-flare", sheet: "gpt-image-2.6-sunburst" };
/** Rough previews to stream while a picture draws: more for the cover, the first thing the reader sees. */
const PREVIEWS = { cover: 2, page: 1 };
const SHEET_FILE = "characters.jpg";
const SHEET_PHOTOS = 6;
const AMBIENCE_SECONDS = 20;
const MUSIC_SECONDS = 60;
/** Ambience and music land at this loudness so the viewer's fixed gains hold for every book. Narration is left as made. */
const BED_LOUDNESS = { lufs: -24, truePeak: -2, maxGain: 30 };
/** At most this many ElevenLabs requests per book, so two books together stay under the account's cap. */
const ELEVENLABS_PER_BOOK = 3;
const running = new Map();

/** Step errors are saved in job.json and logged: never with a key in them. */
const redact = (text) => String(text).replace(/sk-[A-Za-z0-9_*-]{4,}/g, "sk-…");

const assetsDir = (id) => path.join(bookDir(id), "assets");

export function initialSteps(brief) {
  return [...(brief.research ? [step("research")] : []), step("planning")];
}

/** Media steps for a planned book: narration first, then the character sheet, the cover and the other art, ambience
 * and music. */
function mediaSteps(book) {
  const ambiences = [...new Set(book.pages.map((page) => page.ambience?.prompt).filter(Boolean))];
  const drawn = book.pages.filter((page) => page.illustration);
  return [
    ...book.pages.filter((page) => page.text.trim()).map((page) => step("audio", page.id)),
    ...(drawn.length && book.characters?.length ? [step("sheet")] : []),
    ...drawn.map((page) => step("art", page.id)),
    ...ambiences.map((_, i) => step("ambience", String(i))),
    ...(book.music ? [step("music")] : []),
  ];
}

async function research(job, env) {
  const topic = job.brief.research;
  const where = [job.brief.place, job.brief.dates].filter(Boolean).join(", ");
  const context = `For a ${job.brief.audience === "child" ? "children's " : ""}${job.brief.kind}${where ? ` about ${where}` : ""}. Cite at least two different websites, such as a historical society, an encyclopedia or a newspaper, not only the place's own site.`;
  const queries = [`${topic}: history and key dates`, `${topic}: notable facts and things to see`];
  const settled = await Promise.allSettled(queries.map((query) => lookup(query, context, { env })));
  const found = settled.filter(({ status }) => status === "fulfilled").map(({ value }) => value);
  if (!found.length) throw settled[0].reason;
  const sources = [];
  const notes = found.map(({ answer, sources: cited }) => ({
    answer,
    sourceIds: cited.map(({ title, url }) => {
      const clean = new URL(url);
      clean.searchParams.delete("utm_source");
      let source = sources.find((known) => known.url === clean.href);
      if (!source) sources.push(source = { id: `s${sources.length + 1}`, title, url: clean.href });
      return source.id;
    }),
  }));
  return { notes, sources };
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, ["-hide_banner", "-nostats", ...args], { maxBuffer: 16 * 1024 * 1024, timeout: 120_000 },
      (error, _stdout, stderr) => (error ? reject(new Error(`ffmpeg failed: ${stderr.trim().split("\n").at(-1)}`)) : resolve(stderr)));
  });
}

async function loudness(file) {
  const report = await ffmpeg(["-i", file, "-af", "loudnorm=print_format=json", "-f", "null", "-"]);
  const { input_i, input_tp } = JSON.parse(report.slice(report.lastIndexOf("{"), report.lastIndexOf("}") + 1));
  return { lufs: Number(input_i), truePeak: Number(input_tp) };
}

/** Save an mp3 bed at BED_LOUDNESS: one plain gain, plus a fast peak limiter only when the gain would clip transients
 * (footsteps, splashes). Not loudnorm's dynamic mode, which pumps on a looped ambience. */
async function saveBed(id, file, mp3) {
  const target = path.join(bookDir(id), "media", file);
  const source = `${target}.source.mp3`;
  await writeFile(source, mp3);
  try {
    const before = await loudness(source);
    if (!Number.isFinite(before.lufs)) {
      await writeFile(target, mp3);
      return mediaUrl(id, file);
    }
    const gain = Math.min(BED_LOUDNESS.lufs - before.lufs, BED_LOUDNESS.maxGain);
    const limited = before.truePeak + gain > BED_LOUDNESS.truePeak;
    const ceiling = 10 ** ((BED_LOUDNESS.truePeak - 2) / 20);
    const filters = [`volume=${gain.toFixed(2)}dB`, ...(limited ? [`alimiter=limit=${ceiling.toFixed(3)}:level=0:attack=5:release=80`] : [])];
    await ffmpeg(["-v", "error", "-y", "-i", source, "-af", filters.join(","), "-ar", "44100", "-c:a", "libmp3lame", "-b:a", "128k", target]);
    console.log(`Book ${id} ${file}: ${before.lufs.toFixed(1)} LUFS, gain ${gain.toFixed(1)} dB${limited ? ", peaks limited" : ""}.`);
  } finally {
    await rm(source, { force: true });
  }
  return mediaUrl(id, file);
}

async function saveMedia(id, file, bytes) {
  await writeFile(path.join(bookDir(id), "media", file), bytes);
  return mediaUrl(id, file);
}

const readAssets = (id, assetIds) => Promise.all(assetIds.map((assetId) => readFile(path.join(assetsDir(id), `${assetId}-sm.jpg`))));
const sheetFile = (id) => path.join(bookDir(id), "media", SHEET_FILE);

function sheetPrompt(characters) {
  return [
    "A character reference sheet for a picture book. Show each character below once, full body, standing side by side and facing the viewer, evenly lit on a plain pale neutral background, with nothing else in the picture. Keep each one's face, hair, colouring and outfit exactly as described, so they can be drawn the same way on every page.",
    ...characters.map(({ name, look }) => `- ${name}: ${look}`),
  ].join("\n");
}

/** What each media step makes, and where its result goes in the book. */
const MEDIA = {
  async audio(job, pageId, env) {
    const { pages, cast, language } = job.book;
    const i = pages.findIndex((page) => page.id === pageId);
    const { audio, alignment, speakers } = await narratePage({
      page: pages[i], cast, language, previousText: pages[i - 1]?.text, nextText: pages[i + 1]?.text,
    }, env);
    const url = await saveMedia(job.id, `${pageId}-audio.mp3`, audio);
    await update(job.id, () => { pages[i].audio = { url, alignment, speakers }; });
  },
  /** One drawing of every main character, the first reference for every page. A sheet already on disk is kept. */
  async sheet(job, _target, env) {
    const file = sheetFile(job.id);
    const drawn = await access(file).then(() => true, () => false);
    if (!drawn) {
      const { characters } = job.book;
      const photoIds = [...new Set(characters.flatMap(({ refAssetIds }) => refAssetIds))].slice(0, SHEET_PHOTOS);
      const jpeg = await illustrate({
        prompt: sheetPrompt(characters), refImages: await readAssets(job.id, photoIds), imageStyle: job.brief.imageStyle,
        size: ART.size, quality: ART.quality, model: ART.sheet,
      }, env);
      await writeFile(`${file}.tmp`, jpeg);
      await rename(`${file}.tmp`, file);
    }
    await update(job.id, () => { job.book.characterSheet = { url: mediaUrl(job.id, SHEET_FILE) }; });
  },
  /** A page's picture. Streamed previews show while it draws (illustration.partial), then the final replaces them. */
  async art(job, pageId, env) {
    const page = job.book.pages.find((candidate) => candidate.id === pageId);
    const sheet = job.book.characterSheet ? [await readFile(sheetFile(job.id))] : [];
    const started = Date.now();
    const previewTimes = [];
    const onPreview = async (jpeg, index) => {
      try {
        const url = await saveMedia(job.id, `${pageId}-art-preview${index}.jpg`, jpeg);
        await update(job.id, () => Object.assign(page.illustration, { url, partial: true }));
        previewTimes.push(((Date.now() - started) / 1000).toFixed(1));
      } catch (error) {
        console.error(`Book ${job.id} art ${pageId}: could not show preview ${index}.`, error.message);
      }
    };
    let jpeg;
    try {
      jpeg = await illustrate({
        prompt: sheet.length
          ? `${page.illustration.prompt}\n\nThe first reference image is the book's character sheet. Draw every character in it exactly as they look there: face, hair, colouring, build and outfit. Do not copy its plain background or side-by-side pose.`
          : page.illustration.prompt,
        refImages: [...sheet, ...await readAssets(job.id, page.illustration.refAssetIds)],
        imageStyle: job.brief.imageStyle, size: ART.size, quality: ART.quality,
        model: page.layout === "cover" ? ART.cover : ART.page,
        previews: page.layout === "cover" ? PREVIEWS.cover : PREVIEWS.page, onPreview,
      }, env);
    } catch (error) {
      // A preview that never got its final stays as the page's picture, no longer marked as still drawing.
      if (page.illustration.partial) await update(job.id, () => { page.illustration.partial = false; });
      throw error;
    }
    const url = await saveMedia(job.id, `${pageId}-art.jpg`, jpeg);
    await update(job.id, () => Object.assign(page.illustration, { url, partial: false }));
    console.log(`Book ${job.id} art ${pageId}: ${sheet.length ? "with" : "without"} character sheet, previews at [${previewTimes.join(", ")}] s, final at ${((Date.now() - started) / 1000).toFixed(1)} s.`);
  },
  async ambience(job, index, env) {
    const prompt = [...new Set(job.book.pages.map((page) => page.ambience?.prompt).filter(Boolean))][Number(index)];
    const url = await saveBed(job.id, `ambience-${index}.mp3`, await ambience({ prompt, seconds: AMBIENCE_SECONDS }, env));
    await update(job.id, () => {
      for (const page of job.book.pages) if (page.ambience?.prompt === prompt) page.ambience.url = url;
    });
  },
  async music(job, _target, env) {
    const url = await saveBed(job.id, "music.mp3", await music({ prompt: job.book.music.prompt, seconds: MUSIC_SECONDS }, env));
    await update(job.id, () => { job.book.music.url = url; });
  },
};

/** Run one step unless it is already done; record its outcome. Returns true when the step succeeded. A stopped job
 * (its guest left) starts no more steps. */
async function runStep(job, item, work, signal) {
  if (item.state === "done") return true;
  if (signal?.aborted) return false;
  const started = Date.now();
  try {
    await work();
    await update(job.id, () => Object.assign(item, { state: "done", error: null, ms: Date.now() - started }));
    return true;
  } catch (error) {
    const message = redact(error.message);
    console.error(`Book ${job.id} ${item.kind}${item.target ? ` ${item.target}` : ""} failed.`, message);
    await update(job.id, () => Object.assign(item, { state: "failed", error: message, ms: Date.now() - started }));
    return false;
  }
}

async function run(id, { env: callerEnv, signal }) {
  // The provider fetches read env.signal, so stopping the job also cuts off the request in flight.
  const env = signal ? { ...callerEnv, signal } : callerEnv;
  const job = await loadJob(id);
  const find = (kind) => job.steps.find((item) => item.kind === kind);
  if (find("research")) {
    const before = find("research").state;
    await runStep(job, find("research"), async () => {
      const found = await research(job, env);
      await update(id, () => { job.research = found; });
    }, signal);
    // The plan is written from the research: research that succeeds only now (a retry) needs a new plan to use it.
    if (before !== "done" && find("research").state === "done" && find("planning").state === "done") {
      await update(id, () => { find("planning").state = "pending"; });
    }
  }
  const planned = await runStep(job, find("planning"), async () => {
    const book = await planBook(job, assetsDir(id), env);
    await rm(sheetFile(id), { force: true }); // A sheet on disk belongs to the previous plan.
    await update(id, () => {
      job.book = book;
      job.steps = [...job.steps.filter((item) => !MEDIA[item.kind]), ...mediaSteps(book)];
    });
  }, signal);
  if (!planned) {
    await update(id, () => Object.assign(job, { status: "failed", error: `Planning failed: ${find("planning").error}` }));
    return;
  }
  if (job.book.cast.some(({ voiceId }) => !voiceId) && !signal?.aborted) {
    try {
      const cast = await pickVoices(structuredClone(job.book.cast), { language: job.book.language }, env);
      await update(id, () => { job.book.cast = cast; });
    } catch (error) {
      console.error(`Book ${id} could not pick voices; narration falls back to the default voice.`, error.message);
    }
  }
  const elevenLabs = limit(ELEVENLABS_PER_BOOK);
  const art = limit(3);
  const media = (item) => () => runStep(job, item, () => MEDIA[item.kind](job, item.target, env), signal);
  // Pages wait for the character sheet; if it fails they draw without it.
  const sheet = find("sheet") ? runStep(job, find("sheet"), () => MEDIA.sheet(job, null, env), signal) : Promise.resolve();
  await Promise.all([sheet, ...job.steps.filter((item) => MEDIA[item.kind] && item.kind !== "sheet" && item.state !== "done").map((item) =>
    (item.kind === "art" ? sheet.then(() => art(media(item))) : elevenLabs(media(item))))]);
  await update(id, () => Object.assign(job, signal?.aborted ? { status: "failed", error: "The book was stopped." } : { status: "ready" }));
}

/** Start or resume a job's background run, spending `ctx.env`; `ctx.signal` stops it. A second call while it runs is
 * a no-op. The ctx stays off the job, which is saved whole to job.json. Returns the run, which never rejects. */
export function start(id, ctx) {
  if (running.has(id)) return running.get(id);
  const task = run(id, ctx)
    .catch(async (error) => {
      const message = redact(error.message);
      console.error(`Book ${id} failed.`, message);
      await update(id, (job) => Object.assign(job, { status: "failed", error: `The book could not be made: ${message}` }))
        .catch(() => {});
    })
    .finally(() => running.delete(id));
  running.set(id, task);
  return task;
}

export const isRunning = (id) => running.has(id);
