import { api as authFetch, requireSignIn } from "../auth.js";
import { GENRES, IMAGE_STYLES, PALETTES, isHexColour } from "./style-options.js";
import { dominantColours, sampleColours } from "./palette.js";
import { makeCollage } from "./makers/collage.js";
import { renderBook } from "./makers/storybook.js";
import { makeVideo } from "./makers/video.js";

await requireSignIn({ needsKey: true });

const MAX_FILES = 20;
const STYLE_KEY = "sidekick.create.style";
const STYLE_QUESTION = "Any special style or instructions?";
const VOICE_KEY = "sidekick.create.voice";
const FIRST_QUESTION = "Lovely! What would you like to make? A collage, a storybook for kids, or a video for socials?";
const FOLLOW_UP_QUESTIONS = {
  collage: "Which layout would you like? Grid, polaroid, or mosaic?",
  video: "What format would you like? A reel, square, or wide video?",
};
const JUST_MAKE_IT = "Just make it";
const STORY_REQUEST = "Make a storybook for kids.";
const CHAT_TURNS = 20;
const BOOK_POLL_MS = 2000;
const BOOK_STAGES = {
  research: "Looking things up", planning: "Writing the pages", illustrating: "Drawing the pictures",
  narrating: "Recording the narration", sound: "Adding sound",
};
const byId = (id) => document.getElementById(id);
const options = [...document.querySelectorAll("[data-kind]")];
const dropZone = byId("drop-zone");
const fileInput = byId("files");
const followUp = byId("follow-up");
const intent = byId("intent");
const intentText = byId("intent-text");
const voiceToggle = byId("voice-toggle");
const mic = byId("mic");
const preview = byId("result-preview");
const download = byId("download");
const uploads = [];
const instructions = byId("style-instructions");
const palettePreset = byId("palette-preset");
const swatches = byId("palette-swatches");

let savedStyle = {};
try { savedStyle = JSON.parse(localStorage.getItem(STYLE_KEY)) || {}; } catch {}
let imageStyle = Object.hasOwn(IMAGE_STYLES, savedStyle.imageStyle) ? savedStyle.imageStyle : "Photo";
const genres = { video: "" };
for (const [type, choices] of Object.entries(GENRES)) {
  if (Object.hasOwn(genres, type) && choices.includes(savedStyle.genres?.[type])) genres[type] = savedStyle.genres[type];
}
instructions.value = typeof savedStyle.instructions === "string" ? savedStyle.instructions.slice(0, 500) : "";
let palette = Array.isArray(savedStyle.palette) && savedStyle.palette.length === 5 && savedStyle.palette.every(isHexColour)
  ? savedStyle.palette : [...PALETTES.Mono];
let paletteMode = Object.hasOwn(PALETTES, savedStyle.paletteMode) || savedStyle.paletteMode === "custom"
  ? savedStyle.paletteMode : "auto";
let paletteRun = 0;
let kind;
/** The storybook interview in progress: its draft book, the chat turns so far, and how to cancel it. */
let interview = null;
/** This session's draft book: its id, each tile's upload (resolving to its asset id), and deletions still running. */
let draft = null;
let screen = "edit";
let resultUrl;
let voiceEnabled = true;
let voiceQueue = Promise.resolve();
let voiceSession = new AbortController();
let audioContext;
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const recognition = Recognition ? new Recognition() : null;
let listening = false;
const narrationAvailable = request("status").then(({ elevenlabs }) => elevenlabs).catch(() => false);

try { voiceEnabled = localStorage.getItem(VOICE_KEY) !== "off"; } catch {}

function updateVoiceToggle() {
  voiceToggle.setAttribute("aria-pressed", voiceEnabled);
  voiceToggle.textContent = voiceEnabled ? "🔊" : "🔇";
}

function unlockVoice() {
  if (!voiceEnabled || !window.AudioContext) return;
  audioContext ??= new AudioContext();
  if (audioContext.state !== "running") audioContext.resume().catch(() => {});
}

function stopVoice() {
  voiceSession.abort();
  voiceSession = new AbortController();
  voiceQueue = Promise.resolve();
}

function speak(text) {
  if (!voiceEnabled || listening || !text) return;
  const { signal } = voiceSession;
  voiceQueue = voiceQueue.then(async () => {
    if (signal.aborted) return;
    if (await narrationAvailable && audioContext?.state === "running" && !signal.aborted) {
      try {
        const blob = await request("narrate", { text }, true, signal);
        const buffer = await audioContext.decodeAudioData(await blob.arrayBuffer());
        if (signal.aborted) return;
        if (audioContext.state !== "running") throw new Error("Audio is suspended");
        await new Promise((resolve) => {
          const source = audioContext.createBufferSource();
          source.buffer = buffer;
          source.connect(audioContext.destination);
          const stop = () => source.stop();
          source.onended = () => {
            signal.removeEventListener("abort", stop);
            source.disconnect();
            resolve();
          };
          source.start();
          signal.addEventListener("abort", stop, { once: true });
        });
        return;
      } catch {
        // Browser speech is also available when the MP3 cannot play.
      }
    }
    if (signal.aborted || !window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
    await new Promise((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "en-SG";
      const finish = () => {
        signal.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        window.speechSynthesis.cancel();
        finish();
      };
      utterance.onend = utterance.onerror = finish;
      signal.addEventListener("abort", stop, { once: true });
      window.speechSynthesis.speak(utterance);
    });
  }).catch(() => {});
}

function notice(id, message = "") {
  const element = byId(id);
  element.textContent = message;
  element.hidden = !message;
}

function updateScreen() {
  const editing = screen === "edit";
  byId("uploads").hidden = !editing;
  byId("question").hidden = !editing || !uploads.length;
  byId("progress").hidden = screen !== "build";
  byId("result").hidden = screen !== "result";
  byId("media-list").hidden = !uploads.length;
  byId("upload-count").textContent = `${uploads.length} / ${MAX_FILES}`;
  dropZone.classList.toggle("has-media", !!uploads.length);
  byId("choose").disabled = uploads.length >= MAX_FILES;
}

function saveStyle() {
  try {
    localStorage.setItem(STYLE_KEY, JSON.stringify({
      instructions: instructions.value, imageStyle, genres, palette, paletteMode,
    }));
  } catch {}
}

function renderChips(id, name, values, selected, change) {
  const container = byId(id);
  container.replaceChildren(...values.map(value => {
    const label = document.createElement("label");
    const input = document.createElement("input");
    const caption = document.createElement("span");
    input.type = "radio";
    input.name = name;
    input.value = value;
    input.checked = value === selected;
    caption.textContent = value === "Photo" ? "Photo (as is)" : value || "Any";
    input.addEventListener("change", () => {
      change(value);
      saveStyle();
    });
    label.append(input, caption);
    return label;
  }));
}

function renderPalette() {
  palettePreset.value = paletteMode;
  swatches.replaceChildren(...palette.map((colour, index) => {
    const input = document.createElement("input");
    input.type = "color";
    input.value = colour;
    input.setAttribute("aria-label", `Palette colour ${index + 1}`);
    input.addEventListener("input", () => {
      palette[index] = input.value;
      paletteMode = palettePreset.value = "custom";
      saveStyle();
    });
    return input;
  }));
}

async function refreshPalette() {
  const run = ++paletteRun;
  if (paletteMode !== "auto") return;
  await Promise.all(uploads.map(({ poster }) => poster));
  if (run !== paletteRun || paletteMode !== "auto") return;
  const colours = dominantColours(uploads.flatMap(({ colours }) => colours || []));
  palette = colours.length ? colours : [...PALETTES.Mono];
  renderPalette();
  saveStyle();
}

for (const name of Object.keys(PALETTES)) palettePreset.add(new Option(name, name));
palettePreset.addEventListener("change", () => {
  paletteMode = palettePreset.value;
  if (paletteMode === "auto") {
    void refreshPalette();
    return;
  }
  palette = [...PALETTES[paletteMode]];
  renderPalette();
  saveStyle();
});
instructions.addEventListener("input", saveStyle);
renderPalette();
renderChips("image-style-chips", "imageStyle", Object.keys(IMAGE_STYLES), imageStyle, value => {
  imageStyle = value;
});

function selectKind(value) {
  kind = value;
  interview?.abort.abort();
  interview = null;
  byId("interview").hidden = kind !== "story";
  intent.querySelector('[type="submit"]').disabled = false;
  options.forEach((button) => {
    const selected = button.dataset.kind === kind;
    button.setAttribute("aria-pressed", selected);
    byId(`${button.dataset.kind}-settings`)?.toggleAttribute("hidden", !selected);
  });
  followUp.hidden = !kind || kind === "story";
  instructions.placeholder = {
    video: "Focus on our day at the beach",
    collage: "Any special style or instructions?",
  }[kind] || "";
  const choices = Object.hasOwn(genres, kind) && GENRES[kind];
  byId("genre-settings").hidden = !choices;
  if (choices) renderChips("genre-chips", "genre", ["", ...choices], genres[kind], value => {
    genres[kind] = value;
  });
  mic.setAttribute("aria-label", kind && kind !== "story" ? "Speak custom instructions" : "Speak your answer");
  byId("quality-settings").hidden = kind !== "video";
  intentText.placeholder = kind === "story" ? "Or type your answer…" :
    kind ? "Or tell Sidekick your choice…" : "Or tell Sidekick what you want…";
  notice("intent-error");
  notice("build-error");
  stopVoice();
  if (kind) unlockVoice();
  if (kind === "story") void startInterview();
  else if (kind) speak(`${FOLLOW_UP_QUESTIONS[kind]} ${STYLE_QUESTION}`);
}

/** fetch that returns the JSON reply, or throws its error message with the HTTP status. */
async function api(url, init) {
  const response = await authFetch(url, init);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || `Request failed (${response.status}).`), { status: response.status });
  return result;
}

/** Upload one file to a draft book. A type the book can't read goes up as its JPEG preview instead. */
async function uploadAsset(id, { file, poster }) {
  const send = (body, type, name) => api(`../api/books/${encodeURIComponent(id)}/assets`, {
    method: "POST",
    headers: {
      "Content-Type": type,
      "X-File-Name": encodeURIComponent(name),
      ...(file.lastModified ? { "X-Taken-At": new Date(file.lastModified).toISOString() } : {}),
    },
    body,
  });
  try {
    return (await send(file, file.type, file.name)).asset.id;
  } catch (error) {
    const src = error.status === 415 && await poster;
    if (!src) throw error;
    return (await send(await (await fetch(src)).blob(), "image/jpeg", `${file.name}.jpg`)).asset.id;
  }
}

/** The session's draft book, made once. A draft that is already being made, or is gone, is replaced by a new one. */
async function draftBook(signal) {
  const book = draft;
  if (book) {
    try {
      if ((await api(`../api/books/${encodeURIComponent(await book.id)}`, { cache: "no-store", signal })).status !== "draft" && draft === book) draft = null;
    } catch (error) {
      if (error.status !== 404) throw error;
      if (draft === book) draft = null;
    }
  }
  if (!draft) {
    // Made without the interview's signal: an interview restarted while this runs shares the same new draft.
    const fresh = draft = { id: null, uploads: new Map(), queue: Promise.resolve(), removals: new Set() };
    fresh.id = api("../api/books", { method: "POST" }).then(({ id }) => id, (error) => {
      if (draft === fresh) draft = null;
      throw error;
    });
  }
  return draft;
}

/** Upload each tile to the draft once, one at a time. Uploads belong to the draft, so restarting the interview never cancels one. */
function uploadNew(book) {
  for (const item of uploads) {
    if (book.uploads.has(item)) continue;
    const upload = book.queue.then(async () => (book.uploads.get(item) === upload ? uploadAsset(await book.id, item) : null));
    // A failed upload is forgotten, so the next interview tries it again.
    upload.catch(() => book.uploads.get(item) === upload && book.uploads.delete(item));
    book.uploads.set(item, upload);
    book.queue = upload.catch(() => {});
  }
  return Promise.all([...uploads.map((item) => book.uploads.get(item)), ...book.removals]);
}

/** A removed tile leaves the draft too: once its upload has an asset id, delete it. The next look waits for this. */
function removeUpload(item) {
  const book = draft;
  const upload = book?.uploads.get(item);
  if (!upload) return;
  book.uploads.delete(item);
  const removal = upload
    .then(async (assetId) => assetId && api(`../api/books/${encodeURIComponent(await book.id)}/assets/${encodeURIComponent(assetId)}`, { method: "DELETE" }))
    .catch((error) => console.warn("Could not remove the file from the draft book.", error))
    .finally(() => book.removals.delete(removal));
  book.removals.add(removal);
}

/** Storybook: upload new files to the session's draft book, let Sidekick look, then run the same interview as the main chat. */
async function startInterview() {
  const run = interview = { id: null, turns: [], question: "", busy: false, abort: new AbortController() };
  const { signal } = run.abort;
  byId("interview-turns").replaceChildren();
  setInterviewBusy(run, "Taking a look at your photos and videos…");
  speak("Let me take a look.");
  try {
    const book = await draftBook(signal);
    run.id = await book.id;
    await uploadNew(book);
    await api(`../api/books/${encodeURIComponent(run.id)}/look`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: STORY_REQUEST }), signal,
    });
    run.busy = false;
    const videos = uploads.filter(({ file }) => file.type.startsWith("video/")).length;
    const counts = [[uploads.length - videos, "photo"], [videos, "video"]].filter(([count]) => count)
      .map(([count, noun]) => `${count} ${noun}${count === 1 ? "" : "s"}`);
    await answerInterview(`Attached ${counts.join(" and ")}. ${STORY_REQUEST}`, { echo: false });
  } catch (error) {
    if (signal.aborted) return;
    setInterviewBusy(run, "");
    notice("intent-error", `${error.message} Choose Storybook to try again.`);
  }
}

function setInterviewBusy(run, status) {
  if (interview !== run) return;
  run.busy = Boolean(status);
  byId("interview-status").textContent = status;
  byId("interview-status").hidden = !status;
  byId("interview").setAttribute("aria-busy", run.busy);
  byId("interview").querySelectorAll(".answer-chips button").forEach((button) => { button.disabled = run.busy; });
  intent.querySelector('[type="submit"]').disabled = run.busy;
}

function interviewLine(role, text) {
  const line = document.createElement("li");
  line.className = role;
  line.textContent = text;
  byId("interview-turns").append(line);
  return line;
}

function answerChips({ options = [], confirm = false }) {
  const answers = confirm
    ? (options.length ? options : ["Make it"])
    : [...options.filter((option) => option.toLowerCase().replace(/[.!]+$/, "") !== JUST_MAKE_IT.toLowerCase()), JUST_MAKE_IT];
  const group = document.createElement("li");
  group.className = "answer-chips";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Quick answers");
  group.append(...answers.map((answer, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = answer;
    if (confirm ? index === 0 : answer === JUST_MAKE_IT) button.className = "make-it";
    button.addEventListener("click", () => void answerInterview(answer));
    return button;
  }));
  return group;
}

/** Send one answer to the interview. Sidekick replies with the next question, the summary, or the book it started. */
async function answerInterview(text, { echo = true } = {}) {
  const run = interview;
  text = text.trim().slice(0, 1000);
  if (!run?.id || run.busy || !text) return;
  notice("intent-error");
  if (listening) recognition.abort();
  stopVoice();
  const line = echo && interviewLine("user", text);
  if (echo) intentText.value = "";
  run.turns.push({ role: "user", text });
  setInterviewBusy(run, "Sidekick is thinking…");
  try {
    const result = await api("../api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turns: run.turns.slice(-CHAT_TURNS), book: { id: run.id } }),
      signal: run.abort.signal,
    });
    if (interview !== run) return;
    if (result.book?.id) {
      interview = null;
      showBook(result.book.id, result.text);
      return;
    }
    if (!result.interview) throw new Error("Sidekick couldn't start the questions.");
    run.turns.push({ role: "assistant", text: result.text, ...(result.confirm === true ? { confirm: true } : {}) });
    run.question = result.text;
    byId("interview-turns").querySelector(".answer-chips")?.remove();
    interviewLine("assistant", result.text);
    byId("interview-turns").append(answerChips(result));
    setInterviewBusy(run, "");
    intent.scrollIntoView({ block: "nearest" });
    speak(result.text);
  } catch (error) {
    if (run.abort.signal.aborted || interview !== run) return;
    run.turns.pop();
    if (line) {
      line.remove();
      intentText.value ||= text;
    }
    setInterviewBusy(run, "");
    notice("intent-error", run.turns.length ? error.message : `${error.message} Choose Storybook to try again.`);
  }
}

/** Show the book Sidekick started in the preview, and fill it in as pages, art and narration arrive. */
function showBook(id, text) {
  clearResult();
  const status = document.createElement("p");
  status.className = "book-status";
  status.setAttribute("aria-live", "polite");
  status.textContent = "Getting started…";
  const container = document.createElement("div");
  preview.append(status, container);
  const open = byId("open-book");
  open.href = `../book/?id=${encodeURIComponent(id)}`;
  open.hidden = false;
  download.hidden = true;
  byId("result-title").textContent = "Your storybook";
  screen = "result";
  updateScreen();
  window.scrollTo(0, 0);
  byId("result-title").focus();
  speak(text || "Making your book now.");
  void watchBook(id, status, container);
}

async function watchBook(id, status, container) {
  for (let delay = 0; ; delay = BOOK_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!container.isConnected) return;
    try {
      const job = await api(`../api/books/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (!container.isConnected) return;
      if (job.book?.pages?.length) renderBook(container, job.book);
      const { done = 0, total = 0 } = job.progress ?? {};
      if (job.status === "making") {
        status.textContent = `${BOOK_STAGES[job.stage] ?? "Getting started"}…${total ? ` ${done} of ${total}` : ""}`;
        continue;
      }
      status.textContent = job.status === "ready" ? "" : job.error || "Some of this book couldn't be made.";
      status.hidden = job.status === "ready";
      if (job.status === "ready") speak("Your storybook is ready.");
      return;
    } catch (error) {
      if (error.status === 404) {
        status.textContent = "This book is no longer available.";
        return;
      }
      status.textContent = "Lost the connection. Trying again…";
    }
  }
}

function mediaReady(media, event, start) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(fail, 10000);
    function cleanup() {
      clearTimeout(timer);
      media.removeEventListener(event, ready);
      media.removeEventListener("error", fail);
    }
    function ready() { cleanup(); resolve(); }
    function fail() { cleanup(); reject(new Error("Could not read this file.")); }
    media.addEventListener(event, ready);
    media.addEventListener("error", fail);
    start();
  });
}

async function makePreview(file) {
  const url = URL.createObjectURL(file);
  const video = file.type.startsWith("video/");
  const media = video ? document.createElement("video") : new Image();
  try {
    if (video) {
      media.muted = true;
      media.playsInline = true;
      media.preload = "auto";
      await mediaReady(media, "loadeddata", () => { media.src = url; });
      if (media.duration > 0.15 && Number.isFinite(media.duration)) {
        await mediaReady(media, "seeked", () => { media.currentTime = Math.min(0.25, media.duration / 2); });
      }
    } else {
      await mediaReady(media, "load", () => { media.src = url; });
    }

    const width = video ? media.videoWidth : media.naturalWidth;
    const height = video ? media.videoHeight : media.naturalHeight;
    const scale = Math.min(1, 768 / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(media, 0, 0, canvas.width, canvas.height);
    return { src: canvas.toDataURL("image/jpeg", 0.78), colours: sampleColours(canvas) };
  } finally {
    if (video) {
      media.removeAttribute("src");
      media.load();
    }
    URL.revokeObjectURL(url);
  }
}

function addFiles(files) {
  if (screen !== "edit") return;
  const firstUpload = !uploads.length;
  unlockVoice();
  const media = [...files].filter(({ type }) => /^(image|video)\//.test(type));
  const available = MAX_FILES - uploads.length;
  const messages = [];
  if (media.length > available) messages.push("You can add up to 20 photos and videos.");
  if (media.length < files.length) messages.push("Choose photo or video files.");
  notice("upload-error", messages.join(" "));
  notice("build-error");

  for (const file of media.slice(0, available)) {
    const tile = document.createElement("li");
    tile.title = file.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${file.name}`);
    if (file.type.startsWith("video/")) {
      const marker = document.createElement("span");
      marker.className = "media-type";
      marker.textContent = "▶";
      marker.setAttribute("aria-label", "Video");
      tile.append(marker);
    }
    tile.append(remove);
    byId("media-list").append(tile);
    const item = { file, poster: makePreview(file).then(({ src, colours }) => {
      item.colours = colours;
      const image = new Image();
      image.src = src;
      image.alt = file.name;
      tile.prepend(image);
      return src;
    }).catch(() => {
      tile.title = `${file.name} (preview unavailable)`;
      const label = document.createElement("span");
      label.className = "media-type";
      label.textContent = "!";
      label.setAttribute("aria-label", "Preview unavailable");
      tile.querySelector(".media-type")?.remove();
      tile.prepend(label);
      return null;
    }) };
    uploads.push(item);
    remove.addEventListener("click", () => {
      uploads.splice(uploads.indexOf(item), 1);
      removeUpload(item);
      void refreshPalette();
      const next = tile.nextElementSibling || tile.previousElementSibling;
      tile.remove();
      if (!uploads.length || kind === "story") selectKind(uploads.length ? kind : undefined);
      notice("upload-error");
      notice("build-error");
      updateScreen();
      (next?.querySelector("button") || byId("choose")).focus();
    });
  }
  updateScreen();
  if (firstUpload && uploads.length) speak(FIRST_QUESTION);
  else if (kind === "story" && available && media.length) selectKind(kind);
  void refreshPalette();
}

async function request(endpoint, body, blob = false, signal) {
  const response = await authFetch(`../api/create/${endpoint}`, body && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) {
    const details = await response.json().catch(() => null);
    throw new Error(details?.error || `Request failed (${response.status}).`);
  }
  return blob ? response.blob() : response.json();
}

function setProgress(message) {
  byId("progress-text").textContent = message;
  speak(message);
}

async function narrate(text, container = preview) {
  try {
    return await request("narrate", { text }, true);
  } catch (error) {
    if (container.isConnected) {
      notice("narration-error", `Narration unavailable. ${error.message}`);
    }
    return undefined;
  }
}

async function build(settings) {
  if (screen !== "edit" || !kind || !uploads.length) return;
  notice("build-error");
  notice("narration-error");
  if (listening) recognition.abort();
  unlockVoice();
  stopVoice();
  screen = "build";
  setProgress("Preparing your photos and videos…");
  updateScreen();
  window.scrollTo(0, 0);

  try {
    let blob, filename, title, media;
    await refreshPalette();
    const style = {
      instructions: instructions.value.trim() || undefined,
      genre: genres[kind] || undefined,
      imageStyle,
      palette: [...palette],
    };
    const quality = settings.get("quality");
    const files = uploads.map(({ file }) => file);
    const images = await Promise.all(uploads.map(({ poster }) => poster));
    const unreadable = images.indexOf(null);
    if (unreadable !== -1) throw new Error(`Could not read ${files[unreadable].name}. Remove it and try again.`);

    if (kind === "collage") {
      setProgress("Putting your collage together…");
      const collageFiles = await Promise.all(files.map(async (file, index) => {
        if (!file.type.startsWith("video/")) return file;
        const poster = await fetch(images[index]).then((response) => response.blob());
        return new File([poster], `${file.name}.jpg`, { type: poster.type });
      }));
      blob = await makeCollage(collageFiles, { layout: settings.get("layout"), style });
      filename = "sidekick-collage.png";
      title = "Your collage";
      media = new Image();
      media.alt = "Your photos arranged as a collage";
    } else {
      setProgress("Writing your video script…");
      const { script, captions } = await request("script", { images, style, quality });
      setProgress("Recording your voiceover…");
      const narrationAudio = await narrate(script);
      setProgress("Rendering video…");
      blob = await makeVideo(files, { narrationAudio, captions, aspect: settings.get("aspect"), style });
      filename = "sidekick-video.webm";
      title = "Your video";
      media = document.createElement("video");
      media.controls = true;
      media.playsInline = true;
    }

    resultUrl = URL.createObjectURL(blob);
    download.href = resultUrl;
    download.download = filename;
    if (media) {
      media.src = resultUrl;
      preview.append(media);
    }
    byId("result-title").textContent = title;
    screen = "result";
    updateScreen();
    byId("result-title").focus();
    speak(`${title} is ready.`);
  } catch (error) {
    stopVoice();
    clearResult();
    screen = "edit";
    notice("build-error", error.message || "Could not make your project. Try again.");
    updateScreen();
    byId("build-error").scrollIntoView({ block: "nearest" });
  }
}

function clearResult() {
  preview.querySelectorAll("audio, video").forEach((media) => media.pause());
  preview.replaceChildren();
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  resultUrl = undefined;
  download.removeAttribute("href");
  download.hidden = false;
  byId("open-book").hidden = true;
  notice("narration-error");
}

function startEditing(reset) {
  clearResult();
  draft = null;
  selectKind();
  const customInstructions = instructions.value;
  followUp.reset();
  instructions.value = customInstructions;
  renderPalette();
  for (const input of byId("image-style-chips").querySelectorAll("input")) input.checked = input.value === imageStyle;
  updateQualityHint();
  intent.reset();
  if (reset) {
    uploads.length = 0;
    void refreshPalette();
    byId("media-list").replaceChildren();
    notice("upload-error");
  }
  screen = "edit";
  updateScreen();
  byId(reset ? "choose" : "question-title").focus();
  if (!reset && uploads.length) speak(FIRST_QUESTION);
}

byId("choose").addEventListener("click", () => {
  unlockVoice();
  fileInput.click();
});
fileInput.addEventListener("change", () => {
  addFiles(fileInput.files);
  fileInput.value = "";
});
dropZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  dropZone.classList.add("dragging");
});
dropZone.addEventListener("dragleave", (event) => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove("dragging");
});
dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("dragging");
  addFiles(event.dataTransfer.files);
});

function updateQualityHint() {
  const quality = followUp.elements.quality.value;
  notice("quality-hint", {
    detailed: "This can take up to a minute.",
    max: "This can take a couple of minutes.",
  }[quality]);
}

function applyFollowUpAnswer(text) {
  if (kind === "collage") {
    const layout = text.match(/\b(grid|polaroid|mosaic)\b/i)?.[0].toLowerCase();
    if (layout) {
      followUp.elements.layout.value = layout;
      return true;
    }
  }
  if (kind === "video") {
    const format = text.match(/\b(square|wide|reels?)\b/i)?.[0].toLowerCase();
    if (format) {
      followUp.elements.aspect.value = { square: "1:1", wide: "16:9" }[format] || "9:16";
      return true;
    }
  }
  return false;
}

options.forEach((button) => button.addEventListener("click", () => selectKind(button.dataset.kind)));
intent.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = intentText.value.trim();
  if (kind === "story") {
    void answerInterview(text);
    return;
  }
  if (applyFollowUpAnswer(text)) {
    notice("intent-error");
    followUp.scrollIntoView({ block: "nearest" });
    return;
  }
  const match = text.match(/\b(collage|(?:story\s*)?books?|stor(?:y|ies)|videos?|reels?)\b/i)?.[0].toLowerCase();
  if (!match) {
    notice("intent-error", {
      collage: "Try saying grid, polaroid, or mosaic.",
      video: "Try saying reel, square, or wide.",
    }[kind] || "Tell Sidekick if you want a collage, storybook, or video.");
    return;
  }
  selectKind(match === "collage" ? "collage" : /^(video|reel)/.test(match) ? "video" : "story");
  followUp.scrollIntoView({ block: "nearest" });
});
followUp.addEventListener("change", (event) => {
  if (event.target.name === "quality") updateQualityHint();
});
followUp.addEventListener("submit", (event) => {
  event.preventDefault();
  build(new FormData(followUp));
});
byId("another").addEventListener("click", () => startEditing(false));
byId("reset").addEventListener("click", () => startEditing(true));
preview.addEventListener("play", () => stopVoice(), true);

updateVoiceToggle();
voiceToggle.addEventListener("click", () => {
  voiceEnabled = !voiceEnabled;
  try { localStorage.setItem(VOICE_KEY, voiceEnabled ? "on" : "off"); } catch {}
  updateVoiceToggle();
  if (voiceEnabled) {
    unlockVoice();
    if (screen === "edit" && uploads.length) {
      speak(kind === "story" ? interview?.question || "" : kind ? `${FOLLOW_UP_QUESTIONS[kind]} ${STYLE_QUESTION}` : FIRST_QUESTION);
    }
  } else {
    stopVoice();
  }
});

if (recognition) {
  mic.hidden = false;
  mic.addEventListener("click", () => {
    if (listening) {
      recognition.stop();
      return;
    }
    stopVoice();
    unlockVoice();
    notice("intent-error");
    recognition.lang = "en-SG";
    try {
      recognition.start();
      listening = true;
      mic.setAttribute("aria-pressed", "true");
    } catch {
      notice("intent-error", "The microphone couldn’t start. You can type your answer.");
    }
  });
  recognition.onresult = (event) => {
    listening = false;
    if (screen !== "edit" || !uploads.length) return;
    const answer = event.results[0][0].transcript;
    if (kind && kind !== "story") {
      instructions.value = answer.trim().slice(0, 500);
      saveStyle();
      instructions.focus();
      return;
    }
    intentText.value = answer;
    intent.requestSubmit();
  };
  recognition.onerror = ({ error }) => {
    if (error !== "aborted") notice("intent-error", "Sidekick couldn’t hear an answer. Try again or type it.");
  };
  recognition.onend = () => {
    listening = false;
    mic.setAttribute("aria-pressed", "false");
  };
}

function demoFiles() {
  const colors = [["#bbb7db", "#51477d"], ["#e8ad8c", "#9b5654"], ["#9ac9b5", "#355f56"]];
  return Promise.all(colors.map(([sky, hill], index) => {
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext("2d");
    context.fillStyle = sky;
    context.fillRect(0, 0, 640, 480);
    context.fillStyle = "#fff4cc";
    context.beginPath();
    context.arc(135 + index * 155, 150, 52, 0, 2 * Math.PI);
    context.fill();
    context.fillStyle = hill;
    context.beginPath();
    context.moveTo(0, 410);
    context.bezierCurveTo(165, 140 + index * 35, 310, 420, 640, 230);
    context.lineTo(640, 480);
    context.lineTo(0, 480);
    context.fill();
    return new Promise((resolve) => canvas.toBlob((blob) => {
      resolve(new File([blob], `Demo photo ${index + 1}.jpg`, { type: blob.type }));
    }, "image/jpeg", 0.88));
  }));
}

if (new URLSearchParams(location.search).get("demo") === "question") demoFiles().then(addFiles);
