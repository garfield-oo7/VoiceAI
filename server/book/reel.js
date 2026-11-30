import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { FFMPEG, probe, run } from "./ingest.js";
import { bookDir, loadJob, mediaUrl, update } from "./store.js";

const WIDTH = 1080;
const HEIGHT = 1920;
const FPS = 30;
/** Seconds after each page's narration, on a page with no narration, and extra on the last page. */
const GAP = 0.5;
const SILENT = 3;
const ENDING = 1.5;
const ZOOM = 0.08;
/** Narration and the music bed both arrive near -24 LUFS. Like the viewer's mixer, the bed sits about 9 LU under the
 * narration between reads and is ducked further while someone speaks; then the mix is raised to a phone-friendly level. */
const MUSIC_GAIN = 0.35;
const DUCK = "sidechaincompress=threshold=0.03:ratio=8:attack=20:release=500";
const LOUDNESS = "loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000";
const CAPTION_CHARS = 110;
const OSASCRIPT = "/usr/bin/osascript";
const TEMP_PREFIX = "reel-tmp-";
const running = new Map();

/** JXA (AppKit) that draws white text to PNGs: a caption on a dark rounded box sized to the text, or a full title card. */
const DRAW_TEXT = `
ObjC.import("AppKit");
function run(argv) {
  for (const { text, out, width, height, size, align, card } of JSON.parse(argv[0])) {
    const style = $.NSParagraphStyle.defaultParagraphStyle.mutableCopy;
    style.alignment = align;
    style.lineSpacing = size * 0.15;
    const attrs = $.NSMutableDictionary.alloc.init;
    attrs.setObjectForKey($.NSFont.boldSystemFontOfSize(size), "NSFont");
    attrs.setObjectForKey($.NSColor.whiteColor, "NSColor");
    attrs.setObjectForKey(style, "NSParagraphStyle");
    const pad = card ? 96 : 44;
    const options = 1 | 2;
    const textHeight = Math.ceil($(text).boundingRectWithSizeOptionsAttributes($.NSMakeSize(width - pad * 2, 10000), options, attrs).size.height);
    const h = card ? height : textHeight + pad * 2;
    const rep = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null, width, h, 8, 4, true, false, "NSDeviceRGBColorSpace", 0, 0);
    $.NSGraphicsContext.saveGraphicsState;
    $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(rep));
    if (card) {
      $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.15, 0.2, 0.3, 1).setFill;
      $.NSBezierPath.fillRect($.NSMakeRect(0, 0, width, h));
    } else {
      $.NSColor.colorWithCalibratedRedGreenBlueAlpha(0, 0, 0, 0.58).setFill;
      $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(0, 0, width, h), 32, 32).fill;
    }
    $(text).drawWithRectOptionsAttributes($.NSMakeRect(pad, (h - textHeight) / 2, width - pad * 2, textHeight), options, attrs);
    $.NSGraphicsContext.restoreGraphicsState;
    rep.representationUsingTypeProperties(4, $()).writeToFileAtomically(out, true);
  }
}`;

/** The reel's text for a page: the book title on the cover, else the heading, else the first sentence. */
function captionFor(page, book) {
  const text = (page.layout === "cover" ? book.title : page.heading) || page.text.trim().split(/(?<=[.!?])\s+|(?<=[。！？])/)[0] || "";
  return text.length > CAPTION_CHARS ? `${text.slice(0, CAPTION_CHARS - 1).trimEnd()}…` : text;
}

/** A media url of this book as a file on disk, or null when it is missing. */
function localFile(id, folder, name) {
  const file = name && path.join(bookDir(id), folder, path.basename(name));
  return file && existsSync(file) ? file : null;
}

/** What each page shows and how long it lasts. */
async function planScenes(id, book) {
  const scenes = [];
  for (const [i, page] of book.pages.entries()) {
    const image = localFile(id, "media", page.illustration?.url) ?? localFile(id, "assets", page.photos[0] && `${page.photos[0].assetId}.jpg`);
    const narration = localFile(id, "media", page.audio?.url);
    const spoken = narration ? (await probe(narration)).duration : 0;
    const seconds = (spoken ? spoken + GAP : SILENT) + (i === book.pages.length - 1 ? ENDING : 0);
    const frames = Math.round(seconds * FPS);
    scenes.push({ page, image, narration, caption: captionFor(page, book), frames, seconds: frames / FPS });
  }
  return scenes;
}

/** Draw every caption and title card in one osascript run. Without osascript (not macOS), pages get no text. */
async function drawText(dir, scenes) {
  const align = process.arch === "arm64" ? 1 : 2; // NSTextAlignmentCenter differs by CPU on macOS.
  const jobs = [];
  for (const [i, scene] of scenes.entries()) {
    if (!scene.image) {
      scene.image = path.join(dir, `card-${i}.png`);
      jobs.push({ text: scene.caption || " ", out: scene.image, width: WIDTH, height: HEIGHT, size: 84, align, card: true });
    } else if (scene.caption) {
      scene.captionFile = path.join(dir, `caption-${i}.png`);
      jobs.push({ text: scene.caption, out: scene.captionFile, width: WIDTH - 120, size: 54, align, card: false });
    }
  }
  if (!jobs.length) return;
  try {
    if (!existsSync(OSASCRIPT)) throw new Error("osascript is missing");
    await run(OSASCRIPT, ["-l", "JavaScript", "-e", DRAW_TEXT, JSON.stringify(jobs)], 60_000);
  } catch (error) {
    console.error("Reel captions could not be drawn; the reel has no text.", error.message);
  }
  for (const scene of scenes) {
    if (scene.captionFile && !existsSync(scene.captionFile)) delete scene.captionFile;
    if (!existsSync(scene.image)) scene.image = null;
  }
}

/** One page as silent H.264: the picture fitted over a blurred copy of itself, a slow zoom, and the caption on top. */
async function renderScene(scene, out) {
  const { frames } = scene;
  const input = scene.image ? ["-i", scene.image] : ["-f", "lavfi", "-i", `color=c=0x26334d:s=${WIDTH}x${HEIGHT}:d=1`];
  const zoom = `scale=${WIDTH * 2}:${HEIGHT * 2},zoompan=z='1+${ZOOM}*on/${frames}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS}`;
  const filters = [
    `[0:v]split[a][b]`,
    `[a]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},gblur=sigma=40,eq=brightness=-0.12[bg]`,
    `[b]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease[fg]`,
    `[bg][fg]overlay=(W-w)/2:'max((H-h)/2-160,0)',${zoom}${scene.captionFile ? "[z];[z][1:v]overlay=(W-w)/2:H-h-240," : ","}format=yuv420p[v]`,
  ];
  await run(FFMPEG, [
    "-v", "error", "-y", ...input, ...(scene.captionFile ? ["-i", scene.captionFile] : []),
    "-filter_complex", filters.join(";"), "-map", "[v]", "-frames:v", String(frames),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-profile:v", "high", "-pix_fmt", "yuv420p", "-r", String(FPS), out,
  ], 300_000);
}

/** Join the pages and lay the narration (each page padded to its length) over the music bed, as a web-ready MP4. */
async function mux(dir, scenes, music, out) {
  const list = path.join(dir, "scenes.txt");
  await writeFile(list, scenes.map((_, i) => `file 'scene-${i}.mp4'\n`).join(""));
  const total = scenes.reduce((sum, { seconds }) => sum + seconds, 0);
  const inputs = ["-f", "concat", "-safe", "0", "-i", list];
  const filters = [];
  const audio = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";
  for (const [i, { narration, seconds }] of scenes.entries()) {
    if (narration) {
      inputs.push("-i", narration);
      filters.push(`[${inputs.filter((arg) => arg === "-i").length - 1}:a]${audio},apad=whole_dur=${seconds},atrim=duration=${seconds}[n${i}]`);
    } else {
      filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${seconds}[n${i}]`);
    }
  }
  filters.push(`${scenes.map((_, i) => `[n${i}]`).join("")}concat=n=${scenes.length}:v=0:a=1${music ? ",asplit[voice][key]" : `,${LOUDNESS}[mix]`}`);
  if (music) {
    inputs.push("-stream_loop", "-1", "-i", music);
    const fade = Math.max(0, total - 2).toFixed(2);
    filters.push(`[${scenes.filter(({ narration }) => narration).length + 1}:a]${audio},volume=${MUSIC_GAIN},atrim=duration=${total},afade=t=out:st=${fade}:d=2[bed]`);
    filters.push(`[bed][key]${DUCK}[ducked]`);
    filters.push(`[voice][ducked]amix=inputs=2:duration=first:normalize=0,${LOUDNESS}[mix]`);
  }
  await run(FFMPEG, [
    "-v", "error", "-y", ...inputs, "-filter_complex", filters.join(";"), "-map", "0:v", "-map", "[mix]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-t", total.toFixed(3), "-movflags", "+faststart", out,
  ], 600_000);
}

async function render(id, token, signal) {
  const job = await loadJob(id);
  const current = () => job.reel?.token === token && !signal?.aborted;
  const dir = path.join(bookDir(id), `${TEMP_PREFIX}${token}`);
  // A render cut short by a restart leaves its folder behind; nothing else uses these.
  for (const name of await readdir(bookDir(id))) {
    if (name.startsWith(TEMP_PREFIX)) await rm(path.join(bookDir(id), name), { recursive: true, force: true });
  }
  await mkdir(dir, { recursive: true });
  try {
    const scenes = await planScenes(id, job.book);
    await update(id, () => { if (current()) job.reel.progress = { done: 0, total: scenes.length + 1 }; });
    await drawText(dir, scenes);
    for (const [i, scene] of scenes.entries()) {
      if (!current()) return;
      await renderScene(scene, path.join(dir, `scene-${i}.mp4`));
      await update(id, () => { if (current()) job.reel.progress.done = i + 1; });
    }
    const out = path.join(dir, "reel.mp4");
    await mux(dir, scenes, localFile(id, "media", job.book.music?.url), out);
    if (!current()) return;
    await rename(out, path.join(bookDir(id), "media", "reel.mp4"));
    const url = `${mediaUrl(id, "reel.mp4")}?v=${Date.now()}`;
    await update(id, () => {
      if (current()) Object.assign(job.reel, { status: "ready", url, error: null, progress: { done: scenes.length + 1, total: scenes.length + 1 } });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Start (or, after a restart, start over) rendering a ready book's narrated reel to media/reel.mp4. A second call while
 * it runs is a no-op. Returns the render, which never rejects; `signal` stops it between scenes.
 */
export function startReel(id, signal) {
  if (running.has(id)) return running.get(id);
  const token = randomUUID();
  const started = Date.now();
  const task = update(id, (job) => { job.reel = { status: "making", url: null, error: null, progress: null, token }; })
    .then(() => render(id, token, signal))
    .then(() => console.log(`Book ${id} reel made in ${((Date.now() - started) / 1000).toFixed(1)} s.`))
    .catch(async (error) => {
      console.error(`Book ${id} reel failed.`, error.message);
      await update(id, (job) => {
        if (job.reel?.token === token) Object.assign(job.reel, { status: "failed", error: "The video could not be made." });
      }).catch(() => {});
    })
    .finally(() => running.delete(id));
  running.set(id, task);
  return task;
}

export const isReelRunning = (id) => running.has(id);
