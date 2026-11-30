import { setupLibrary, uploadLibraryImage } from "./library.js";

const API = {
  chat: "api/chat",
  books: "api/books",
  interview: "api/chat/interview",
  lookup: "api/lookup",
  session: "session",
  weather: "weather",
  frame: "frame.jpg",
  calls: "https://api.openai.com/v1/realtime/calls",
  channel: "oai-events",
};
const EVENT = {
  error: "error",
  sessionCreated: "session.created",
  speechStarted: "input_audio_buffer.speech_started",
  speechStopped: "input_audio_buffer.speech_stopped",
  userDone: "conversation.item.input_audio_transcription.completed",
  userFailed: "conversation.item.input_audio_transcription.failed",
  assistantDelta: "response.output_audio_transcript.delta",
  assistantDone: "response.output_audio_transcript.done",
  playbackStarted: "output_audio_buffer.started",
  playbackStopped: "output_audio_buffer.stopped",
  playbackCleared: "output_audio_buffer.cleared",
  truncated: "conversation.item.truncated",
  responseCreated: "response.created",
  responseDone: "response.done",
  createItem: "conversation.item.create",
  createResponse: "response.create",
  cancelResponse: "response.cancel",
  clearPlayback: "output_audio_buffer.clear",
  clearInput: "input_audio_buffer.clear",
  commitInput: "input_audio_buffer.commit",
};
const ITEM = {
  message: "message",
  image: "input_image",
  text: "input_text",
  assistantText: "output_text",
  toolCall: "function_call",
  toolOutput: "function_call_output",
};
const MIC_RESUME_DELAY_MS = 400;
// Speech starts about this long after output_audio_buffer.started and ends this long before .stopped (measured over WebRTC).
const SPEECH_LEAD_MS = 200;
const SPEECH_TAIL_MS = 100;
// Milliseconds of speech per output audio token at speed 1, the same on both tiers (measured: 49.9 at 1.0, 58.4 at 0.85).
const SPEECH_MS_PER_TOKEN = 49.7;
// Received audio energy per ms below this is silence. A silence this long is a pause between clauses, and any silence
// is one while the highlight is holding at a clause's end.
const SPEECH_SILENCE_ENERGY = 0.000002;
const SPEECH_PAUSE_MS = 200;
const SPEECH_POLL_MS = 50;
// A pause re-anchors the highlight only to a clause start this close to the estimate (in characters), and the
// highlight holds at a clause's end until the voice pauses there or the estimate is this far past it.
const SPEECH_SNAP_WEIGHT = 14;
const FILLER_TRANSCRIPTS = new Set(["uh", "um", "hmm", "hm", "you", "thank you", "thanks"]);
// One-word answers to the book interview's confirm questions, in each supported language.
const SHORT_ANSWERS = new Set(["yes", "yeah", "yep", "no", "nope", "ok", "对", "是", "好", "不", "行", "ya", "tak", "ஆம்", "சரி"]);
const POLL_INTERVAL_MS = 1_000;
const LOOKUP_TIMEOUT_MS = 12_000;
const FRAME_WIDTH = 640;
const BRAND = document.title.split(" · ")[0];
const SCRAPBOOK_KEY = "sidekick.scrapbook";
const HISTORY_KEY = "sidekick.history";
const CAMERA_ID_KEY = "sidekick.cameraId";
const FACING_KEY = "sidekick.facing";
const SINK_KEY = "sidekick.sinkId";
const VOICES = {
  marin: "Marin (warm)", cedar: "Cedar (deep)", alloy: "Alloy", ash: "Ash", ballad: "Ballad",
  coral: "Coral", echo: "Echo", sage: "Sage", shimmer: "Shimmer", verse: "Verse",
};
const LANGUAGES = { auto: "Auto", English: "English", "中文": "中文", "Bahasa Melayu": "Bahasa Melayu", "தமிழ்": "தமிழ்" };
const TIERS = { Fast: "gpt-realtime-2.1-mini", Best: "gpt-realtime-2.1" };
const MAX_MEMORIES = 20;
const MAX_SESSIONS = 30;
const CHAT_TURNS = 20;
const JPEG_PREFIX = "data:image/jpeg;base64,";
const LIBRARY_JPEG_LENGTH = JPEG_PREFIX.length + Math.floor(1_000_000 / 3) * 4;
const BOOK_POLL_MS = 2_500;
const LOOK_MESSAGE_LENGTH = 2000;
const JUST_MAKE_IT = "Just make it";
/** How the voice interview's summary starts (the interview instructions ask for this phrase). */
const BOOK_SUMMARY = /here['’]?s what i['’]?ll make/i;
const UPLOAD_TYPES = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heif",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/x-m4v",
  txt: "text/plain", md: "text/markdown", pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const ATTACHMENT_NAMES = { photo: ["photo", "photos"], video: ["video", "videos"], story: ["story file", "story files"] };
const BOOK_STAGES = {
  research: "Looking things up", planning: "Writing the pages", illustrating: "Drawing the pictures",
  narrating: "Recording the narration", sound: "Adding sound",
};
const VOICE_GREETING = 'Say one short greeting. In English, say "Hi! What would you like to talk about?"';

const callButton = document.querySelector("#call");
const stopVoiceButton = document.querySelector("#stop-voice");
const composer = document.querySelector("#composer");
const message = document.querySelector("#message");
const sendButton = document.querySelector("#send");
const attachButton = document.querySelector("#attach");
const attachInput = document.querySelector("#attach-input");
const attachmentList = document.querySelector("#attachments");
const chat = document.querySelector("#chat");
const library = document.querySelector("#library");
const suggestions = document.querySelector("#suggestions");
const status = document.querySelector("#status");
const textStatus = document.querySelector("#text-status");
const video = document.querySelector("#phone-camera");
const image = document.querySelector("#xiao-camera");
const demoCamera = document.querySelector("#demo-camera");
const demo = new URLSearchParams(location.search).get("demo") === "1";
const cameraScreen = document.querySelector("#camera-screen");
const cameraPanel = document.querySelector("#camera-panel");
const cameraToggle = document.querySelector("#camera-toggle");
const pastChat = document.querySelector("#past-chat");
const pastChatMenu = document.querySelector("#past-chat-menu");
const pastChatTitle = document.querySelector("#past-chat-title");
const pastChatDate = document.querySelector("#past-chat-date");
const pastChatTurns = document.querySelector("#past-chat-turns");
const pastChatEmpty = document.querySelector("#past-chat-empty");
const backToChat = document.querySelector("#back-to-chat");
const pastChatDelete = document.querySelector("#past-chat-delete");
const cameraStart = document.querySelector("#camera-start");
const cameraMessage = document.querySelector("#camera-message");
const cameraInputs = document.querySelectorAll('input[name="camera"]');
const cameraDevice = document.querySelector("#camera-device");
const flipCamera = document.querySelector("#flip-camera");
const shutterFlash = document.querySelector("#shutter-flash");
const speaker = document.querySelector("#speaker");
const audioUnlock = document.querySelector("#audio-unlock");
const soundOutput = document.querySelector("#sound-output");
const soundPicker = document.querySelector("#sound-picker");
const transcript = document.querySelector("#transcript");
const transcriptPanel = document.querySelector("#transcript-panel");
const welcome = document.querySelector("#welcome");
const sidebar = document.querySelector("#sidebar");
const openSidebar = document.querySelector("#open-sidebar");
const closeSidebar = document.querySelector("#close-sidebar");
const libraryMenu = document.querySelector("#library-menu");
const voiceControl = document.querySelector("#voice-control");
const voicePill = document.querySelector("#voice-pill");
const voiceMenu = document.querySelector("#voice-menu");
const voiceSearch = document.querySelector("#voice-search");
const voiceName = document.querySelector("#voice-name");
const voiceTier = document.querySelector("#voice-tier");
const voiceBackdrop = voiceControl.querySelector(".voice-backdrop");
const voiceOptions = document.querySelector("#voice-options");
const allowInterrupt = document.querySelector("#allow-interrupt");
const voiceHint = document.querySelector("#voice-hint");
const backdrop = document.querySelector("#backdrop");
const newChat = document.querySelector("#new-chat");
const historyList = document.querySelector("#history");
const historyEmpty = document.querySelector("#history-empty");
const scrapbook = document.querySelector("#memories");
const scrapbookEmpty = document.querySelector("#scrapbook-empty");
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d");
const mobileCamera = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/i.test(navigator.userAgent));
const desktop = matchMedia("(min-width: 900px)");
const voiceSheet = matchMedia("(max-width: 699px)");
const hasSoundPicker = typeof speaker.setSinkId === "function" && Boolean(navigator.mediaDevices);

let currentCall = null;
let activeConversation = null;
let textRequest = null;
/** Files in the composer, each uploading to the conversation's draft book. */
let attachments = [];
const bookRequests = new WeakMap();
const bookVisibility = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) target.dataset.visible = String(isIntersecting);
});
let camera = null;
let cameraRequested = false;
let cameraAccessGranted = false;
let cameraDeviceId = "";
let preferredFacing = "";
let preferredSink = "";
try {
  cameraDeviceId = localStorage.getItem(CAMERA_ID_KEY) || "";
  const facing = localStorage.getItem(FACING_KEY);
  if (facing === "user" || facing === "environment") preferredFacing = facing;
  preferredSink = localStorage.getItem(SINK_KEY) || "";
  allowInterrupt.checked = localStorage.getItem("sidekick.allowInterrupt") === "true";
} catch {}
let memories = loadMemories();
let sessions = loadHistory();
// Backfill memories saved before sync existed (the server ignores duplicates).
for (const memory of [...memories].reverse()) void syncMemory(memory);

document.querySelector("#wordmark").textContent = BRAND;
document.querySelector("#chat-wordmark").textContent = BRAND;

function setupVoiceOptions(container, preference, options, fallback, display = (value) => options[value]) {
  const key = "sidekick." + preference;
  let selected = fallback;
  try {
    const saved = localStorage.getItem(key);
    if (Object.hasOwn(options, saved)) selected = saved;
  } catch {}
  for (const value of Object.keys(options)) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = display(value);
    button.setAttribute("aria-pressed", String(value === selected));
    button.addEventListener("click", () => {
      container.querySelector("[aria-pressed=true]").setAttribute("aria-pressed", "false");
      button.setAttribute("aria-pressed", "true");
      selected = value;
      try { localStorage.setItem(key, value); } catch {}
      renderVoicePill();
    });
    container.append(button);
  }
  return () => selected;
}

const selectedVoice = setupVoiceOptions(voiceOptions, "voice", VOICES, "marin");
const selectedLanguage = setupVoiceOptions(document.querySelector("#language-options"), "language", LANGUAGES, "auto");
const selectedTier = setupVoiceOptions(document.querySelector("#tier-options"), "tier2", TIERS, "Best", (tier) => tier);
const selectedPace = setupVoiceOptions(document.querySelector("#pace-options"), "pace", {
  "0.85": "Relaxed (0.85)", "1": "Normal (1.0)",
}, "0.85");
const selectedTalkMode = setupVoiceOptions(document.querySelector("#talk-options"), "talkMode", {
  handsFree: "Hands-free", pushToTalk: "Push to talk",
}, "handsFree");
allowInterrupt.addEventListener("change", () => {
  try { localStorage.setItem("sidekick.allowInterrupt", String(allowInterrupt.checked)); } catch {}
});
renderVoicePill();

function renderVoicePill() {
  voiceName.textContent = VOICES[selectedVoice()].split(" ")[0];
  voiceTier.textContent = "· " + selectedTier();
}

function toggleVoiceMenu(open, restoreFocus = true) {
  if (open === !voiceMenu.hidden) return;
  voiceMenu.hidden = voiceBackdrop.hidden = !open;
  voicePill.setAttribute("aria-expanded", String(open));
  if (open) (voiceSheet.matches ? voiceMenu : voiceSearch).focus();
  else if (restoreFocus) voicePill.focus();
}

voicePill.addEventListener("click", () => toggleVoiceMenu(voiceMenu.hidden));
voiceSearch.addEventListener("input", () => {
  const query = voiceSearch.value.trim().toLowerCase();
  for (const button of voiceOptions.children) button.hidden = !button.textContent.toLowerCase().includes(query);
});
voiceSearch.addEventListener("keydown", (event) => {
  if (event.key === "Enter") event.preventDefault();
});
document.addEventListener("pointerdown", (event) => {
  if (event.target === voiceBackdrop || !voiceControl.contains(event.target)) toggleVoiceMenu(false, false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !voiceMenu.hidden) toggleVoiceMenu(false);
});

function setStatus(message, state = "live") {
  status.textContent = message;
  status.dataset.state = state;
  cameraScreen.dataset.voiceState = currentCall?.playing ? "speaking" : currentCall?.hearingSpeech ? "listening" : "idle";
}

function playSpeaker(call) {
  speaker.play().then(() => {
    if (currentCall === call) audioUnlock.hidden = true;
  }, (error) => {
    if (currentCall === call && error.name !== "AbortError") audioUnlock.hidden = false;
  });
}

async function refreshSoundOutputs() {
  if (!hasSoundPicker || soundPicker.disabled) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (soundPicker.disabled) return;
    const outputs = devices.filter(({ kind, deviceId }) => kind === "audiooutput" && deviceId && deviceId !== "default");
    soundPicker.replaceChildren(new Option("System default", ""), ...outputs.map(
      ({ deviceId, label }, index) => new Option(label || "Output " + (index + 1), deviceId)
    ));
    soundOutput.hidden = false;
    soundPicker.value = outputs.some(({ deviceId }) => deviceId === speaker.sinkId) ? speaker.sinkId : "";
    if (preferredSink !== speaker.sinkId && outputs.some(({ deviceId }) => deviceId === preferredSink)) {
      await selectSoundOutput(preferredSink);
    }
  } catch (error) {
    console.warn("Could not list sound outputs.", error);
  }
}

async function selectSoundOutput(deviceId) {
  soundPicker.disabled = true;
  try {
    await speaker.setSinkId(deviceId);
    preferredSink = deviceId;
    try { localStorage.setItem(SINK_KEY, deviceId); } catch {}
  } catch (error) {
    console.warn("Could not change sound output.", error);
  } finally {
    soundPicker.value = Array.from(soundPicker.options).some(({ value }) => value === speaker.sinkId) ? speaker.sinkId : "";
    soundPicker.disabled = false;
  }
}

function showCameraMessage(message, canStart = false) {
  cameraMessage.textContent = message;
  const enabled = demo || cameraRequested;
  cameraPanel.hidden = !enabled;
  cameraToggle.setAttribute("aria-pressed", String(enabled));
  cameraToggle.setAttribute("aria-label", enabled ? "Turn off camera" : "Turn on camera");
  cameraToggle.title = cameraToggle.getAttribute("aria-label");
  cameraToggle.disabled = demo;
  cameraStart.hidden = !enabled || !message;
  cameraStart.disabled = !canStart;
  flipCamera.hidden = !demo && camera?.source !== "phone";
  flipCamera.disabled = demo || Boolean(message) || (!mobileCamera && cameraDevice.options.length < 3);
}

function flashShutter() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  shutterFlash.getAnimations().forEach((animation) => animation.cancel());
  shutterFlash.animate([{ opacity: .26 }, { opacity: 0 }], { duration: 140, easing: "ease-out" });
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function rememberCamera(deviceId) {
  cameraDeviceId = deviceId;
  try {
    if (deviceId) localStorage.setItem(CAMERA_ID_KEY, deviceId);
    else localStorage.removeItem(CAMERA_ID_KEY);
  } catch {}
}

async function refreshCameraDevices() {
  if (!cameraAccessGranted) return;
  const preview = camera;
  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  if (camera !== preview) return;

  const cameras = devices.filter(({ kind, deviceId }) => kind === "videoinput" && deviceId);
  cameraDevice.replaceChildren(new Option("Default camera", ""), ...cameras.map(
    ({ deviceId, label }, index) => new Option(label || "Camera " + (index + 1), deviceId)
  ));
  cameraDevice.hidden = preview?.source !== "phone" || cameras.length < 2;
  flipCamera.disabled = video.hidden || (!mobileCamera && cameras.length < 2);
  if (cameraDeviceId && !cameras.some(({ deviceId }) => deviceId === cameraDeviceId)) {
    rememberCamera("");
    void updateCamera();
  }
  cameraDevice.value = cameraDeviceId;
}

async function updateCamera(retry = false) {
  if (demo) return;
  const source = cameraRequested ? document.querySelector('input[name="camera"]:checked').value : null;
  const usePhone = source === "phone";
  const deviceId = usePhone ? cameraDeviceId : "";
  const facing = mobileCamera && !deviceId ? preferredFacing : "";
  if (camera?.source === source && camera.usePhone === usePhone && camera.deviceId === deviceId &&
      camera.facing === facing && !(retry && camera.failed)) return;

  clearTimeout(camera?.timer);
  stopTracks(camera?.stream);
  video.srcObject = null;
  video.hidden = true;
  image.hidden = true;
  image.removeAttribute("src");
  cameraDevice.hidden = source !== "phone" || cameraDevice.options.length < 3;

  const preview = { source, usePhone, deviceId, facing };
  camera = preview;
  if (source === "xiao") {
    showCameraMessage("Waiting for the XIAO camera…");
    pollImage(preview);
    return;
  }
  if (!usePhone) {
    showCameraMessage("");
    return;
  }

  showCameraMessage("Opening your camera…");
  try {
    const stream = await openDeviceCamera(preview);
    if (!stream) return;
    if (camera !== preview) {
      stopTracks(stream);
      return;
    }
    preview.stream = stream;
    cameraAccessGranted = true;
    const track = stream.getVideoTracks()[0];
    const facing = track.getSettings().facingMode;
    const frontCamera = facing === "user" || (!facing && /FaceTime HD Camera|\bfront camera\b/i.test(track.label));
    video.classList.toggle("is-mirrored", frontCamera);
    video.srcObject = stream;
    video.hidden = false;
    await video.play();
    if (camera === preview) {
      showCameraMessage("");
      void refreshCameraDevices();
    }
  } catch (error) {
    if (camera !== preview) return;
    stopTracks(preview.stream);
    video.srcObject = null;
    video.hidden = true;
    if (deviceId && (error.name === "OverconstrainedError" || error.name === "NotFoundError")) {
      rememberCamera("");
      cameraDevice.value = "";
      void updateCamera();
      return;
    }
    preview.failed = true;
    const blocked = error.name === "NotAllowedError" || error.name === "SecurityError";
    showCameraMessage(blocked ? "Camera blocked. Allow it in your browser settings." : "Camera unavailable. Tap to retry.", true);
  }
}

async function openDeviceCamera(preview) {
  const { deviceId, facing } = preview;
  const media = navigator.mediaDevices;
  if (deviceId) return media.getUserMedia({ video: { deviceId: { exact: deviceId } } });
  if (facing) {
    try {
      return await media.getUserMedia({ video: { facingMode: { exact: facing } } });
    } catch (error) {
      if (camera !== preview) return null;
      if (error.name !== "OverconstrainedError" && error.name !== "NotFoundError") throw error;
    }
  }
  return media.getUserMedia({ video: { facingMode: { ideal: facing || "environment" } } });
}

function pollImage(preview) {
  const poll = () => {
    if (camera === preview) image.src = API.frame + "?t=" + Date.now();
  };
  image.onload = () => {
    if (camera !== preview) return;
    image.hidden = false;
    showCameraMessage("");
    preview.timer = setTimeout(poll, POLL_INTERVAL_MS);
  };
  image.onerror = () => {
    if (camera !== preview) return;
    image.hidden = true;
    showCameraMessage("Waiting for the XIAO camera…");
    preview.timer = setTimeout(poll, POLL_INTERVAL_MS);
  };
  poll();
}

function captureFrame(maxImageLength = Infinity) {
  if (!camera) return null;
  const isPhone = camera.source === "phone";
  const source = isPhone ? video : image;
  const width = isPhone ? video.videoWidth : image.naturalWidth;
  const height = isPhone ? video.videoHeight : image.naturalHeight;
  if (!width || !height || source.hidden || (isPhone && video.readyState < 2)) return null;
  canvas.width = FRAME_WIDTH;
  canvas.height = Math.max(1, Math.round(height * FRAME_WIDTH / width));
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.74, 0.60, 0.44, 0.30, 0.16]) {
    const jpeg = canvas.toDataURL("image/jpeg", quality);
    if (jpeg.startsWith(JPEG_PREFIX) && jpeg.length <= maxImageLength) return jpeg;
  }
  throw new Error("The camera image is too large to send.");
}

function send(call, event) {
  if (currentCall !== call || call.channel?.readyState !== "open") return false;
  call.channel.send(JSON.stringify(event));
  return true;
}

function captureForChannel(call) {
  const dataChannelLimit = call.peer.sctp?.maxMessageSize || 65_536;
  return captureFrame(Math.min(dataChannelLimit, 131_072) - 512);
}

function sendConversationItem(call, role, content) {
  return send(call, {
    type: EVENT.createItem,
    item: { type: ITEM.message, role, content },
  });
}

function sendCurrentFrame(call) {
  try {
    const imageUrl = captureForChannel(call);
    if (imageUrl && sendConversationItem(call, "user", [{ type: ITEM.image, image_url: imageUrl }])) {
      flashShutter();
      void uploadLibraryImage({ image: imageUrl, source: camera.source, kind: "look" });
    }
  } catch (error) {
    console.warn("Could not capture a frame for this voice turn.", error);
  }
}

/** In a book interview any real word can be an answer ("Mia", "6", "Dad"), so only fillers are dropped. */
function isSpeechRequest(text, { interview = false } = {}) {
  const words = text?.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const said = words.join(" ");
  if (!said || FILLER_TRANSCRIPTS.has(said)) return false;
  if (interview || SHORT_ANSWERS.has(said) || words.length >= 2 || /^\p{N}+$/u.test(said)) return true;
  const word = [...(words[0] ?? "")];
  return word.length >= (/\p{Script=Han}/u.test(word[0]) ? 2 : 4);
}

function setMicEnabled(call, enabled) {
  for (const track of call.mic.getAudioTracks()) track.enabled = enabled;
}

function renderTranscriptState() {
  transcriptPanel.hidden = !transcript.childElementCount;
  welcome.hidden = !transcriptPanel.hidden;
}

function transcriptRow(role) {
  const row = document.createElement("li");
  row.dataset.role = role;
  const name = document.createElement("strong");
  name.className = "speaker-label";
  name.textContent = role === "user" ? "You" : BRAND;
  const line = document.createElement("p");
  row.append(name, line);
  return { row, line };
}

function sourceList(sources) {
  const items = (Array.isArray(sources) ? sources : []).flatMap((source) => {
    let url;
    try {
      url = new URL(source?.url);
    } catch {
      return [];
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return [];
    const link = document.createElement("a");
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = typeof source.title === "string" && source.title.trim() ? source.title.trim() : url.hostname;
    const item = document.createElement("li");
    item.append(link);
    return [item];
  });
  if (!items.length) return null;
  const list = document.createElement("ul");
  list.className = "sources";
  list.setAttribute("aria-label", "Sources");
  list.append(...items);
  return list;
}

function addTranscript(role, text, { lines, id, append = false, ...details } = {}) {
  let line = lines?.get(id);
  if (typeof text !== "string" || (!text.trim() && !(line && append))) return;
  const followTranscript = role === "user" && !lines ||
    transcriptPanel.scrollHeight - transcriptPanel.scrollTop - transcriptPanel.clientHeight < 48;
  if (!line) {
    const entry = transcriptRow(role);
    line = entry.line;
    transcript.append(entry.row);
    lines?.set(id, line);
  }
  line.textContent = append ? line.textContent + text : text;
  line.after(...turnDetails(details, { live: true }));
  renderTranscriptState();
  if (followTranscript) transcriptPanel.scrollTop = transcriptPanel.scrollHeight;
}

/**
 * The words of a spoken reply, each with its end weight: characters plus the pause after its punctuation.
 * Han and kana count one character per word, since they have no spaces.
 */
function speechWords(text) {
  let weight = 0;
  return [...text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}][，。！？、]?|[^\s—\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+—?/gu)].map(({ 0: word, index }) => {
    const pause = /[.!?…。！？]["”’)]*$/u.test(word) ? 8 : /[,;:—，、]["”’)]*$/u.test(word) ? 4 : 0;
    weight += word.length + 1 + pause;
    return { start: index, end: index + word.length, weight, pause };
  });
}

/** Highlight ranges over the reply's text node, so the text itself (and the screen reader's log) never changes. */
const speechMarks = globalThis.CSS?.highlights && { word: new Highlight(), unspoken: new Highlight(), cut: new Highlight() };
if (speechMarks) for (const [name, marks] of Object.entries(speechMarks)) CSS.highlights.set("speech-" + name, marks);

/** The weight where the voice stops: the last word's end, without a pause after it. */
function speechEnd(words) {
  return words.length ? words.at(-1).weight - words.at(-1).pause : 0;
}

/** The reply this response is speaking, started on its first transcript delta or audio, whichever comes first. */
function speechFor(call, response) {
  if (call.speech?.response === response) return call.speech;
  finishSpeech(call);
  call.speech = { response, id: null, startedAt: null, tokens: 0, cutMs: null, anchor: { ms: SPEECH_LEAD_MS, weight: 0 }, index: -1, key: "" };
  return call.speech;
}

/**
 * How far into the reply's words the voice is `ms` after its audio started: from the last anchor, at this call's pace,
 * or, once response.done gives the audio token count, at the pace that ends the words when the audio ends.
 */
function speechWeight(call, speech, words, ms) {
  const { anchor } = speech;
  const left = speechEnd(words) - anchor.weight;
  const msPerWeight = speech.tokens && left > 0
    ? Math.max(0, speech.tokens * call.pace.msPerToken - SPEECH_TAIL_MS - anchor.ms) / left
    : call.pace.msPerWeight;
  return anchor.weight + (ms - anchor.ms) / msPerWeight;
}

/**
 * Light the word being said now and dim the words still to come; before the voice starts, every word is to come.
 * A cut reply keeps its unspoken rest dimmed.
 */
function renderSpeech(call) {
  const speech = call.speech;
  const node = speech?.id && call.lines.get(speech.id)?.firstChild;
  if (!speechMarks || node?.nodeType !== Node.TEXT_NODE) return;
  const live = speech.cutMs === null;
  const words = live && (speaker.paused || !audioUnlock.hidden) ? [] : speechWords(node.data);
  const ms = live ? (speech.startedAt === null ? -Infinity : performance.now() - speech.startedAt) : speech.cutMs;
  let reached = words.length ? speechWeight(call, speech, words, ms) : 0;
  // While the audio is being watched, hold on a clause's last word until the voice pauses there, unless the estimate is well past it.
  const clauseEnd = speech.listening && words.find(({ pause, weight }, i) => pause && weight > speech.anchor.weight && i < words.length - 1)?.weight;
  speech.held = clauseEnd && reached >= clauseEnd && reached < clauseEnd + SPEECH_SNAP_WEIGHT;
  if (speech.held) reached = clauseEnd - 1;
  let index = reached < 0 ? -1 : words.findIndex(({ weight }) => weight > reached);
  if (index < 0 && reached >= 0) index = words.length - 1;
  if (live) index = Math.max(index, speech.index);
  const key = words.length + ":" + index + ":" + live;
  if (speech.node === node && speech.key === key) return;
  Object.assign(speech, { node, key, index });
  const range = (start, end = node.length) => {
    const marked = new Range();
    marked.setStart(node, start);
    marked.setEnd(node, end);
    return marked;
  };
  speechMarks.word.clear();
  speechMarks.unspoken.clear();
  if (!words.length) return;
  const { start, end } = words[index] ?? { start: 0, end: 0 };
  if (live) {
    if (end) speechMarks.word.add(range(start, end));
    speechMarks.unspoken.add(range(end));
  } else {
    if (speech.cutRange) speechMarks.cut.delete(speech.cutRange);
    speech.cutRange = range(end);
    speechMarks.cut.add(speech.cutRange);
  }
}

function followSpeech(call, speech) {
  if (currentCall !== call || call.speech !== speech || speech.cutMs !== null) return;
  renderSpeech(call);
  requestAnimationFrame(() => followSpeech(call, speech));
}

/**
 * Watch the received audio's energy. When the voice starts, or comes back after a pause, it is starting the sentence
 * or clause nearest the estimate, so the estimate is re-anchored there.
 */
async function listenSpeech(call, speech) {
  let energy = null;
  let silentSince = speech.startedAt;
  while (currentCall === call && call.speech === speech && speech.cutMs === null) {
    let total;
    (await call.peer.getStats().catch(() => null))?.forEach((report) => {
      if (report.type === "inbound-rtp" && report.kind === "audio") total = report.totalAudioEnergy;
    });
    if (typeof total !== "number") return;
    speech.listening = true;
    const now = performance.now();
    if (energy !== null) {
      const voiced = (total - energy.total) / (now - energy.at) > SPEECH_SILENCE_ENERGY;
      if (!voiced) silentSince ??= now;
      else if (silentSince !== null) {
        if (speech.held || silentSince === speech.startedAt || now - silentSince >= SPEECH_PAUSE_MS) resyncSpeech(call, speech, now - speech.startedAt - SPEECH_POLL_MS / 2);
        silentSince = null;
      }
    }
    energy = { total, at: now };
    await new Promise((resolve) => setTimeout(resolve, SPEECH_POLL_MS));
  }
}

function resyncSpeech(call, speech, ms) {
  const words = speechWords(call.lines.get(speech.id)?.textContent ?? "");
  if (!words.length) return;
  const reached = speechWeight(call, speech, words, ms);
  const starts = [0, ...words.slice(0, -1).filter(({ pause }) => pause).map(({ weight }) => weight)];
  const weight = starts.reduce((best, start) => Math.abs(start - reached) < Math.abs(best - reached) ? start : best);
  if (Math.abs(weight - reached) > SPEECH_SNAP_WEIGHT) return;
  speech.anchor = { ms, weight };
  speech.index = words.findIndex((word) => word.weight > weight);
}

/** The reply was heard to the end: clear the marks and learn this voice's pace for the next reply's first seconds. */
function finishSpeech(call, played = false) {
  const speech = call.speech;
  if (!speech || speech.cutMs !== null) return;
  call.speech = null;
  speechMarks?.word.clear();
  speechMarks?.unspoken.clear();
  const ms = performance.now() - speech.startedAt;
  const total = speech.node && speechEnd(speechWords(speech.node.data));
  if (!played || speech.startedAt === null || ms < 1_000 || !total) return;
  call.pace.msPerWeight = (ms - SPEECH_LEAD_MS - SPEECH_TAIL_MS) / total;
}

/** What a turn shows under its text: attachments, sources, a book card, and (live only) answer chips. */
function turnDetails({ attachments: shared, sources, book, options, confirm, interview }, { live = false } = {}) {
  const nodes = [];
  if (shared?.length) nodes.push(attachmentTiles(shared));
  const list = sourceList(sources);
  if (list) nodes.push(list);
  if (book?.id) nodes.push(bookCard(book.id));
  if (live && (options?.length || interview)) nodes.push(answerChips(options, confirm));
  return nodes;
}

function attachmentTiles(shared) {
  const list = document.createElement("ul");
  list.className = "turn-attachments";
  list.setAttribute("aria-label", "Attachments");
  list.append(...shared.map(({ bookId, name, frame }) => {
    const item = document.createElement("li");
    if (frame) {
      const thumb = document.createElement("img");
      thumb.src = `${API.books}/${encodeURIComponent(bookId)}/assets/${encodeURIComponent(frame)}-sm.jpg`;
      thumb.alt = name;
      thumb.loading = "lazy";
      thumb.addEventListener("error", () => {
        item.className = "file-tile";
        item.textContent = name;
      }, { once: true });
      item.append(thumb);
    } else {
      item.className = "file-tile";
      item.textContent = name;
    }
    return item;
  }));
  return list;
}

function answerChips(options = [], confirm = false) {
  const answers = confirm
    ? (options.length ? options : ["Make it"])
    : [...options.filter((option) => option.toLowerCase().replace(/[.!]+$/, "") !== JUST_MAKE_IT.toLowerCase()), JUST_MAKE_IT];
  const group = document.createElement("div");
  group.className = "answer-chips";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Quick answers");
  group.append(...answers.map((answer, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = answer;
    if (confirm ? index === 0 : answer === JUST_MAKE_IT) button.className = "make-it";
    button.addEventListener("click", () => {
      if (!textRequest && !demo) void sendText(answer);
    });
    return button;
  }));
  return group;
}

function clearAnswerChips() {
  transcript.querySelectorAll(".answer-chips").forEach((group) => group.remove());
}

function bookCard(id) {
  const card = document.createElement("article");
  card.className = "book-card";
  card.dataset.status = "making";
  const cover = document.createElement("img");
  cover.className = "book-cover";
  cover.alt = "";
  cover.hidden = true;
  const info = document.createElement("div");
  info.className = "book-info";
  const title = document.createElement("h3");
  title.textContent = "Your book";
  const stage = document.createElement("p");
  stage.className = "book-stage";
  stage.setAttribute("aria-live", "polite");
  stage.textContent = "Getting started…";
  const bar = document.createElement("progress");
  bar.className = "book-progress";
  bar.max = 1;
  bar.value = 0;
  bar.setAttribute("aria-label", "Book progress");
  const open = document.createElement("a");
  open.className = "book-open";
  open.href = "book/?id=" + encodeURIComponent(id);
  open.target = "_blank";
  open.rel = "noopener";
  open.textContent = "Open book";
  info.append(title, stage, bar, open);
  card.append(cover, info);
  void watchBook(card, id);
  return card;
}

function bookCover(id, job) {
  const page = job.book?.pages?.[0];
  const photo = page?.photos?.[0]?.assetId ?? job.assets?.find(({ frames }) => frames?.length)?.frames[0];
  if (page?.illustration?.url) return page.illustration.url;
  return photo ? `${API.books}/${encodeURIComponent(id)}/assets/${encodeURIComponent(photo)}-sm.jpg` : "";
}

function renderBookCard(card, id, job) {
  const [cover, title, stage, bar, open] = card.querySelectorAll("img, h3, p, progress, a");
  card.dataset.status = job.status;
  title.textContent = job.book?.title || "Your book";
  const src = job.status === "missing" ? "" : bookCover(id, job);
  if (src && cover.getAttribute("src") !== src) cover.src = src;
  cover.hidden = !src;
  const { done = 0, total = 0 } = job.progress ?? {};
  bar.hidden = job.status !== "making";
  bar.max = total || 1;
  bar.value = done;
  open.hidden = job.status === "failed" || job.status === "missing";
  if (job.status === "ready") {
    const pages = job.book?.pages?.length ?? 0;
    stage.textContent = pages ? `Ready · ${pages} pages` : "Ready";
  } else if (job.status === "failed") {
    stage.textContent = job.error || "The book could not be made.";
  } else if (job.status === "missing") {
    stage.textContent = "This book is no longer available.";
  } else {
    stage.textContent = `${BOOK_STAGES[job.stage] ?? "Getting started"}…${total ? ` ${done} of ${total}` : ""}`;
  }
}

/** Poll a book card's status every few seconds while it is on screen and still being made. */
async function watchBook(card, id) {
  bookVisibility.observe(card);
  for (let delay = 0; ; delay = BOOK_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!card.isConnected) break;
    if (document.hidden || card.dataset.visible === "false") continue;
    try {
      const response = await fetch(`${API.books}/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (response.ok) renderBookCard(card, id, await response.json());
      else if (response.status === 404) renderBookCard(card, id, { status: "missing" });
    } catch (error) {
      console.warn("Could not check the book.", error);
    }
    if (!card.isConnected || ["ready", "failed", "missing"].includes(card.dataset.status)) break;
  }
  bookVisibility.unobserve(card);
}

function uploadType(file) {
  const types = Object.values(UPLOAD_TYPES);
  return types.includes(file.type) ? file.type : UPLOAD_TYPES[file.name.split(".").pop().toLowerCase()] ?? "";
}

function draftBookId(conversation) {
  if (conversation.book) return Promise.resolve(conversation.book.id);
  if (!bookRequests.has(conversation)) {
    bookRequests.set(conversation, (async () => {
      const response = await fetch(API.books, { method: "POST" });
      const result = await response.json();
      if (!response.ok || !result.id) throw new Error(result.error || "Could not start a book.");
      conversation.book = { id: result.id, looked: false, needsLook: false };
      return result.id;
    })().finally(() => bookRequests.delete(conversation)));
  }
  return bookRequests.get(conversation);
}

function addFiles(files) {
  const conversation = activeConversation ??= newSession();
  for (const file of files) {
    const mime = uploadType(file);
    const item = {
      file, mime, progress: 0, state: "uploading", error: "", asset: null, xhr: null,
      preview: /^image\/(jpeg|png|webp)$/.test(mime) ? URL.createObjectURL(file) : "",
    };
    attachments.push(item);
    item.done = mime ? uploadAttachment(conversation, item) : Promise.resolve(failAttachment(item, "Attach a photo, video, .txt, .pdf or .docx file."));
  }
  renderAttachments();
}

function failAttachment(item, error) {
  Object.assign(item, { state: "failed", error });
  attachmentChip(item);
  updateSendButton();
}

async function uploadAttachment(conversation, item) {
  try {
    const bookId = await draftBookId(conversation);
    if (!attachments.includes(item)) return;
    item.asset = await sendFile(bookId, item);
    Object.assign(item, { bookId, book: conversation.book });
    // Removed once its bytes were sent: the upload ran on so its asset can be deleted now that its id is known.
    if (!attachments.includes(item)) {
      await deleteUpload(item).catch((error) => console.warn("Could not delete a removed upload.", error));
      return;
    }
    item.state = "done";
    attachmentChip(item);
    updateSendButton();
    shareWithCall(conversation);
  } catch (error) {
    if (error.name !== "AbortError") failAttachment(item, error.message);
  }
}

/** In a live call, files attached with nothing typed go to the call as soon as they finish uploading, so voice can ask about them. */
function shareWithCall(conversation) {
  const call = currentCall;
  if (!call?.ready || call.history !== conversation || textRequest || message.value.trim()) return;
  if (attachments.some(({ state }) => state === "uploading") || !attachments.some(({ state }) => state === "done")) return;
  void sendText("");
}

function sendFile(bookId, item) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const failed = () => reject(new Error(xhr.response?.error || `Could not upload ${item.file.name}.`));
    item.xhr = xhr;
    xhr.open("POST", `${API.books}/${encodeURIComponent(bookId)}/assets`);
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", item.mime);
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(item.file.name));
    // The server reads the photo's own Exif date and place; the file date is only a fallback.
    if (item.file.lastModified) xhr.setRequestHeader("X-Taken-At", new Date(item.file.lastModified).toISOString());
    xhr.upload.onprogress = ({ loaded, total }) => {
      item.progress = total ? loaded / total : 0;
      attachmentChip(item);
    };
    xhr.onload = () => (xhr.status === 201 && xhr.response?.asset ? resolve(xhr.response.asset) : failed());
    xhr.onerror = failed;
    xhr.onabort = () => reject(new DOMException("Upload cancelled.", "AbortError"));
    xhr.send(item.file);
  });
}

/** The composer chip for one attachment, built once and updated in place so focus survives progress events. */
function attachmentChip(item) {
  if (!item.el) {
    const chip = document.createElement("li");
    chip.className = "attachment";
    const thumb = document.createElement(item.preview ? "img" : "span");
    thumb.className = "attachment-thumb";
    if (item.preview) {
      thumb.src = item.preview;
      thumb.alt = "";
    } else {
      thumb.textContent = !item.mime ? "File" : item.mime.startsWith("video/") ? "Video" : item.mime.startsWith("image/") ? "Photo" : "Story";
    }
    const label = document.createElement("span");
    label.className = "attachment-label";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = item.file.name;
    const note = document.createElement("span");
    note.className = "attachment-note";
    const bar = document.createElement("progress");
    bar.max = 1;
    bar.setAttribute("aria-label", "Uploading " + item.file.name);
    label.append(name, note, bar);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.setAttribute("aria-label", "Remove " + item.file.name);
    remove.textContent = "×";
    remove.addEventListener("click", () => removeAttachment(item));
    chip.append(thumb, label, remove);
    item.el = chip;
  }
  const [, label, remove] = item.el.children;
  const [, note, bar] = label.children;
  item.el.dataset.state = item.state;
  bar.hidden = item.state !== "uploading";
  bar.value = item.progress;
  note.textContent = item.error || (item.state === "done" ? "Ready" : item.state === "removing" ? "Removing…" : item.progress >= 1 ? "Reading…" : "");
  remove.hidden = item.state === "removing";
  return item.el;
}

function renderAttachments() {
  attachmentList.replaceChildren(...attachments.map(attachmentChip));
  attachmentList.hidden = !attachments.length;
  updateSendButton();
}

function dropAttachments(items) {
  for (const item of items) {
    // Cancelling after the last byte left races the server's reply, so a sent upload finishes and is deleted instead.
    if (item.progress < 1) item.xhr?.abort();
    if (item.preview) URL.revokeObjectURL(item.preview);
  }
  attachments = attachments.filter((item) => !items.includes(item));
  renderAttachments();
}

/** Take a chip out of the composer. An uploaded file is also deleted from the draft book, so the look and interview never see it. */
async function removeAttachment(item) {
  message.focus();
  if (item.state !== "done") {
    dropAttachments([item]);
    return;
  }
  // "removing" keeps a send that is waiting on uploads from sharing this file.
  Object.assign(item, { state: "removing", error: "" });
  attachmentChip(item);
  try {
    await deleteUpload(item);
    dropAttachments([item]);
  } catch (error) {
    Object.assign(item, { state: "done", error: error.message });
    attachmentChip(item);
  }
}

async function deleteUpload(item) {
  const response = await fetch(`${API.books}/${encodeURIComponent(item.bookId)}/assets/${encodeURIComponent(item.asset.id)}`, { method: "DELETE" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 404) throw new Error(result.error || "Could not remove this file.");
  // The server drops a quick look that saw this file; look again on the next send if anything is left.
  if (response.ok && !result.look && item.book?.looked) {
    Object.assign(item.book, { looked: false, needsLook: result.assets > 0 });
    saveHistory();
  }
}

function describeAttachments(shared) {
  const counts = {};
  for (const { type } of shared) counts[type] = (counts[type] ?? 0) + 1;
  return "Attached " + Object.entries(counts).map(([type, count]) => `${count} ${ATTACHMENT_NAMES[type][count === 1 ? 0 : 1]}`).join(" and ") + ".";
}

/** Wait for the composer's uploads, take them out of the composer, and return the uploaded ones as turn attachments. */
async function finishUploads(items) {
  const waiting = () => items.filter(({ state }) => state === "uploading").length;
  if (waiting()) setTextStatus(`Uploading ${waiting()} of ${items.length}…`, "connecting");
  await Promise.all(items.map(({ done }) => done));
  const uploaded = items.filter(({ state }) => state === "done");
  dropAttachments(uploaded);
  return uploaded.map(({ bookId, asset }) => ({ bookId, type: asset.type, name: asset.name, frame: asset.frames?.[0] ?? null }));
}

async function lookAtUploads(book, text, signal) {
  const response = await fetch(`${API.books}/${encodeURIComponent(book.id)}/look`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: text ? text.slice(0, LOOK_MESSAGE_LENGTH) : undefined }),
    signal,
  });
  const result = await response.json();
  if (!response.ok || !result.look) throw new Error(result.error || "Could not look at what you shared. Try again.");
  Object.assign(book, { looked: true, needsLook: false });
  saveHistory();
}

/** Give a live voice call the book interview as a system message, so it asks the questions out loud. */
async function sendInterview(call) {
  const book = call.history.book;
  if (!book?.looked) return;
  try {
    const response = await fetch(`${API.interview}/${encodeURIComponent(book.id)}`, { signal: call.abort.signal });
    if (!response.ok) return;
    const { instructions } = await response.json();
    sendConversationItem(call, "system", [{ type: ITEM.text, text: instructions }]);
  } catch (error) {
    if (!call.abort.signal.aborted) console.warn("Could not send the book interview to the voice call.", error);
  }
}

async function makeVoiceBook(call, brief) {
  const conversation = call.history;
  const book = conversation.book;
  if (!book?.looked) return { error: "Nothing is attached yet. Ask the user to attach photos, videos or a story with the paperclip button first." };
  // Typed chat checks the confirm chip on the server; voice has none, so refuse a create_book that skipped the summary.
  // After one refusal, any spoken turn lets it through, so a summary in another language never blocks the book.
  if (!call.summarized && !(call.spoken > call.refusedAt)) {
    call.refusedAt = call.spoken;
    return { error: "First say the \"Here's what I'll make\" summary out loud and wait for the user to say yes. Then call create_book." };
  }
  const response = await fetch(`${API.books}/${encodeURIComponent(book.id)}/make`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ brief }),
    signal: call.abort.signal,
  });
  const result = await response.json();
  if (!response.ok) return { error: result.error || "Could not start the book." };
  Object.assign(call, { summarized: false, refusedAt: Infinity });
  if (conversation.book === book) conversation.book = null;
  const text = "Making your book.";
  if (currentCall === call) addTranscript("assistant", text, { book: { id: book.id } });
  recordTurn(conversation, "assistant", text, { book: { id: book.id } });
  return { status: result.status };
}

function dispatchPrompts(call) {
  if (currentCall !== call || !call.ready || call.responseId || call.waitingForResponse || call.toolStatus || call.hearingSpeech) return;
  if (call.toolFollowUp) {
    call.toolFollowUp = false;
    requestResponse(call);
    return;
  }
  const prompt = call.prompts.shift();
  if (!prompt) return;
  if (prompt.voiceTurn) {
    sendCurrentFrame(call);
  }
  requestResponse(call, prompt.greeting ? { instructions: VOICE_GREETING } : undefined);
}

function requestResponse(call, response) {
  call.waitingForResponse = send(call, { type: EVENT.createResponse, response });
  if (call.waitingForResponse) setStatus("Thinking…");
}

function sendVoiceContext(call, { role, text }) {
  return sendConversationItem(call, role, [{ type: role === "user" ? ITEM.text : ITEM.assistantText, text }]);
}

function setTextStatus(text = "", state = "idle") {
  textStatus.textContent = text;
  textStatus.dataset.state = state;
}

function updateSendButton() {
  sendButton.disabled = demo || Boolean(textRequest) ||
    (!message.value.trim() && !attachments.some(({ state }) => state !== "failed"));
}

async function sendText(text) {
  const files = attachments.filter(({ state }) => state !== "failed");
  let photo;
  try {
    photo = files.length ? null : captureFrame(LIBRARY_JPEG_LENGTH);
  } catch (error) {
    setTextStatus(error.message, "error");
    return;
  }
  const source = camera?.source;
  const conversation = activeConversation ??= newSession();
  const request = new AbortController();
  textRequest = request;
  message.value = "";
  updateSendButton();
  if (document.activeElement === sendButton) message.focus();
  clearAnswerChips();

  try {
    const shared = files.length ? await finishUploads(files) : [];
    if (textRequest !== request) return;
    if (!text && !shared.length) {
      setTextStatus("Those files could not be uploaded.", "error");
      return;
    }
    const userText = text || describeAttachments(shared);
    addTranscript("user", userText, { attachments: shared });
    const turn = recordTurn(conversation, "user", userText, { attachments: shared });
    if (currentCall?.ready) sendVoiceContext(currentCall, turn);
    if (photo) {
      flashShutter();
      void uploadLibraryImage({ image: photo, source, kind: "look", prompt: text });
    }
    const book = conversation.book;
    if (book && shared.length) book.needsLook = true;
    if (book?.needsLook) {
      setTextStatus("Looking at what you shared…", "connecting");
      try {
        await lookAtUploads(book, text, request.signal);
      } catch (error) {
        if (request.signal.aborted) throw error;
        // A file the look can't read would fail every later send, and its chip is already gone, so start the draft over.
        console.warn("Could not look at the uploads.", error);
        conversation.book = null;
        saveHistory();
        if (textRequest !== request) return;
        setTextStatus("I couldn't read those files. Attach them again to make a book.", "error");
        return;
      }
      if (textRequest !== request) return;
      const call = currentCall;
      if (call?.ready && call.history === conversation) {
        await sendInterview(call);
        call.prompts.push({});
        dispatchPrompts(call);
        setTextStatus();
        return;
      }
    }

    setTextStatus("Sidekick is thinking…", "connecting");
    const turns = conversation.turns.slice(-CHAT_TURNS).map(({ role, text, confirm }) => ({ role, text: text.slice(0, 4000), confirm }));
    const response = await fetch(API.chat, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        turns, image: photo ?? undefined, language: selectedLanguage(),
        book: conversation.book?.looked ? { id: conversation.book.id } : undefined,
      }),
      signal: request.signal,
    });
    const result = await response.json();
    if (!response.ok || !result.text) throw new Error(result.error || "Sidekick could not reply. Try again.");
    if (textRequest !== request) return;
    if (result.memory && photo) addMemory({ ...result.memory, image: photo }, source);
    if (result.book && conversation.book?.id === result.book.id) conversation.book = null;
    addTranscript("assistant", result.text, result);
    const reply = recordTurn(conversation, "assistant", result.text, result);
    if (currentCall?.ready) sendVoiceContext(currentCall, reply);
    setTextStatus();
  } catch (error) {
    if (textRequest === request) setTextStatus(error.message, "error");
  } finally {
    if (textRequest === request) {
      textRequest = null;
      updateSendButton();
    }
  }
}

function loadMemories() {
  try {
    const stored = JSON.parse(localStorage.getItem(SCRAPBOOK_KEY));
    if (Array.isArray(stored)) {
      return stored.filter((entry) =>
        typeof entry?.image === "string" && entry.image.startsWith(JPEG_PREFIX) &&
        typeof entry.label === "string" &&
        typeof entry.caption === "string" &&
        Number.isFinite(Date.parse(entry.time))
      ).slice(0, MAX_MEMORIES);
    }
  } catch (error) {
    console.warn("Could not load scrapbook.", error);
  }
  return [];
}

function renderMemories() {
  scrapbook.replaceChildren();
  scrapbookEmpty.hidden = memories.length > 0;
  for (const entry of memories) {
    const item = document.createElement("li");
    const card = document.createElement("figure");
    card.className = "memory-card";
    const photo = document.createElement("img");
    photo.src = entry.image;
    photo.alt = entry.caption;
    photo.loading = "lazy";
    const label = document.createElement("h3");
    label.textContent = entry.label;
    const caption = document.createElement("p");
    caption.textContent = entry.caption;
    const time = document.createElement("time");
    time.dateTime = entry.time;
    time.textContent = new Date(entry.time).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const details = document.createElement("figcaption");
    details.append(label, caption, time);
    card.append(photo, details);
    item.append(card);
    scrapbook.append(item);
  }
}

// Send saved memories to the laptop server so the post-trip recap can use them.
function recentConversation() {
  return [...transcript.querySelectorAll(":scope > li")].slice(-6).map((row) => ({
    role: row.dataset.role,
    text: row.querySelector("p")?.textContent ?? "",
  }));
}

async function syncMemory(memory) {
  try {
    const response = await fetch("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(memory),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    console.warn("Could not sync memory to the trip folder.", error);
  }
}

function saveMemory({ label, caption }) {
  if (typeof label !== "string" || typeof caption !== "string" || !label.trim() || !caption.trim()) {
    return { error: "A label and caption are required" };
  }
  const photo = captureFrame(LIBRARY_JPEG_LENGTH);
  if (!photo) return { error: "Camera view unavailable" };
  const memory = {
    label: label.trim(),
    caption: caption.trim(),
    image: photo,
    time: new Date().toISOString(),
  };
  const result = addMemory(memory, camera.source);
  void syncMemory({ ...memory, conversation: recentConversation() });
  if (result.persisted === false) setStatus("Memory added. This browser could not store it.", "error");
  return result;
}

function addMemory(memory, source) {
  const { image, label, caption, time } = memory;
  void uploadLibraryImage({ image, source, kind: "memory", label, caption });
  memories = [memory, ...memories].slice(0, MAX_MEMORIES);
  renderMemories();
  try {
    localStorage.setItem(SCRAPBOOK_KEY, JSON.stringify(memories));
    return { saved: true, label, time };
  } catch (error) {
    console.warn("Could not store scrapbook.", error);
    return { saved: true, persisted: false, label, time };
  }
}

async function fetchWeather(area, signal) {
  if (typeof area !== "string" || !area.trim()) return { error: "An area is required" };
  const response = await fetch(API.weather + "?" + new URLSearchParams({ area }), { signal });
  return response.json();
}

async function lookupInfo(call, query) {
  if (typeof query !== "string" || !query.trim()) return { error: "A query is required" };
  try {
    const response = await fetch(API.lookup, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query.slice(0, 500) }),
      signal: AbortSignal.any([call.abort.signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]),
    });
    const result = await response.json();
    if (!response.ok || !result.answer) return { error: result.error || "Could not look that up right now." };
    call.pendingSources = result.sources;
    return { answer: result.answer, sources: result.sources.map(({ title }) => title) };
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return { error: "The lookup took too long." };
  }
}

async function runTool(call, item) {
  try {
    const args = JSON.parse(item.arguments);
    switch (item.name) {
      case "get_weather":
        return await fetchWeather(args.area, call.abort.signal);
      case "save_memory":
        return saveMemory(args);
      case "lookup_current_info":
        return await lookupInfo(call, args.query);
      case "create_book":
        return await makeVoiceBook(call, args);
      default:
        return { error: "Unknown tool" };
    }
  } catch (error) {
    if (!call.abort.signal.aborted) {
      console.error("Tool failed:", item.name, error);
      setStatus("Could not run " + item.name + ".", "error");
    }
    return { error: "Tool failed" };
  }
}

async function finishResponse(call, response) {
  if (call.responseId === response.id) call.responseId = null;
  if (response.status === "failed" || response.status === "incomplete") {
    setStatus(response.status_details?.error?.message || "Sidekick's response was interrupted.", "error");
  }

  const tools = response.status === "completed"
    ? (response.output ?? []).filter((item) => item.type === ITEM.toolCall && item.status !== "incomplete")
    : [];
  if (tools.length) {
    call.toolStatus = tools.some(({ name }) => name === "lookup_current_info") ? "Checking the web…" : "Working on it…";
    setStatus(call.toolStatus);
    const outputs = await Promise.all(tools.map((item) => runTool(call, item)));
    if (currentCall !== call) return;
    call.toolStatus = null;
    tools.forEach((item, index) => send(call, {
      type: EVENT.createItem,
      item: {
        type: ITEM.toolOutput,
        call_id: item.call_id,
        output: JSON.stringify(outputs[index]),
      },
    }));
    if (!call.responseId && !call.waitingForResponse) requestResponse(call);
    return;
  }
}

async function handleEvent(call, event) {
  switch (event.type) {
    case EVENT.sessionCreated:
      break;
    case EVENT.speechStarted:
      if (call.micMuted) {
        call.mutedSpeechItems.add(event.item_id);
        break;
      }
      call.hearingSpeech = true;
      setStatus("Listening…");
      break;
    case EVENT.speechStopped:
      if (call.mutedSpeechItems.has(event.item_id)) break;
      call.hearingSpeech = false;
      if (!call.playing) setStatus("Listening");
      break;
    case EVENT.userDone:
      if (call.mutedSpeechItems.delete(event.item_id) || !isSpeechRequest(event.transcript, { interview: Boolean(call.history.book?.looked) })) {
        dispatchPrompts(call);
        break;
      }
      clearAnswerChips();
      addTranscript("user", event.transcript, { lines: call.lines, id: event.item_id });
      recordTurn(call.history, "user", event.transcript);
      if (!call.pushToTalk) {
        call.prompts.push({ voiceTurn: true });
        dispatchPrompts(call);
      }
      break;
    case EVENT.userFailed:
      if (!call.mutedSpeechItems.delete(event.item_id)) dispatchPrompts(call);
      break;
    case EVENT.assistantDelta:
      addTranscript("assistant", event.delta, { lines: call.lines, id: event.item_id, append: true });
      speechFor(call, event.response_id).id = event.item_id;
      renderSpeech(call);
      break;
    case EVENT.assistantDone: {
      const sources = call.pendingSources;
      call.pendingSources = null;
      addTranscript("assistant", event.transcript, { lines: call.lines, id: event.item_id, sources });
      recordTurn(call.history, "assistant", event.transcript, { sources });
      call.spoken += 1;
      if (BOOK_SUMMARY.test(event.transcript)) call.summarized = true;
      renderSpeech(call);
      break;
    }
    case EVENT.playbackStarted: {
      call.playing = true;
      if (!call.allowInterrupt && !call.pushToTalk) {
        clearTimeout(call.micResumeTimer);
        call.micMuted = true;
        setMicEnabled(call, false);
      }
      status.dataset.speaking = "true";
      setStatus("Sidekick is speaking…");
      const speech = speechFor(call, event.response_id);
      speech.startedAt = performance.now();
      followSpeech(call, speech);
      void listenSpeech(call, speech);
      break;
    }
    case EVENT.playbackStopped:
    case EVENT.playbackCleared:
      call.playing = false;
      if (call.micMuted) {
        clearTimeout(call.micResumeTimer);
        call.micResumeTimer = setTimeout(() => {
          call.micMuted = false;
          setMicEnabled(call, true);
        }, MIC_RESUME_DELAY_MS);
      }
      status.dataset.speaking = "false";
      if (status.dataset.state === "live" && !call.hearingSpeech) setStatus(call.toolStatus || (call.pushToTalk ? "Hold to talk" : "Listening"));
      if (call.speech?.response === event.response_id) {
        if (event.type === EVENT.playbackStopped) finishSpeech(call, true);
        else if (call.speech.startedAt !== null) {
          call.speech.cutMs = performance.now() - call.speech.startedAt;
          renderSpeech(call);
        }
      }
      break;
    case EVENT.responseCreated:
      call.waitingForResponse = false;
      call.responseId = event.response.id;
      break;
    case EVENT.truncated:
      if (call.speech?.id === event.item_id) {
        call.speech.cutMs = event.audio_end_ms;
        renderSpeech(call);
      }
      break;
    case EVENT.responseDone:
      call.pendingSources = null;
      await finishResponse(call, event.response);
      dispatchPrompts(call);
      if (call.speech?.response === event.response.id) {
        call.speech.tokens = event.response.usage?.output_token_details?.audio_tokens ?? 0;
        // A reply cancelled before its audio started is never played, so it never gets a stop to clear its marks.
        if (call.speech.startedAt === null && event.response.status !== "completed") finishSpeech(call);
      }
      break;
    case EVENT.error:
      call.waitingForResponse = false;
      setStatus(event.error?.message || "OpenAI Realtime error", "error");
      console.error("Realtime error:", event.error);
      break;
    default:
      break;
  }
}

function stopCall(message = "Stopped", state = "idle") {
  const call = currentCall;
  if (!call) return;
  currentCall = null;
  call.abort.abort();
  finishSpeech(call);
  clearTimeout(call.connectionTimer);
  clearTimeout(call.micResumeTimer);
  call.channel?.close();
  call.peer?.close();
  stopTracks(call.mic);
  speaker.pause();
  speaker.srcObject = null;
  audioUnlock.hidden = true;
  status.dataset.speaking = "false";
  setCallActive(false);
  renderHistory();
  setStatus(message, state);
}

function setCallActive(active) {
  const hold = active && currentCall.pushToTalk;
  const label = hold ? "Hold to talk" : active ? "Stop voice" : "Start voice";
  callButton.dataset.hold = String(hold);
  callButton.classList.remove("recording");
  stopVoiceButton.hidden = !hold;
  callButton.classList.toggle("live", active);
  callButton.setAttribute("aria-pressed", String(active));
  callButton.setAttribute("aria-label", label);
  callButton.title = label;
  voiceHint.hidden = !active;
}

async function startCall() {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    setStatus("Open Sidekick over HTTPS in a browser with microphone access.", "error");
    return;
  }

  const pushToTalk = selectedTalkMode() === "pushToTalk";
  const sessionOptions = {
    voice: selectedVoice(),
    model: TIERS[selectedTier()],
    language: selectedLanguage(),
    speed: Number(selectedPace()),
    mic: matchMedia("(pointer: coarse)").matches ? "near" : "far",
    pushToTalk,
    allowInterrupt: allowInterrupt.checked,
  };
  const call = {
    abort: new AbortController(),
    pushToTalk,
    allowInterrupt: sessionOptions.allowInterrupt,
    mutedSpeechItems: new Set(),
    lines: new Map(),
    speech: null,
    pace: { msPerWeight: 48 / sessionOptions.speed, msPerToken: SPEECH_MS_PER_TOKEN / sessionOptions.speed },
    prompts: [],
    spoken: 0,
    summarized: false,
    refusedAt: Infinity,
    history: activeConversation ??= newSession(),
  };
  currentCall = call;
  renderHistory();
  setCallActive(true);
  setStatus("Connecting…", "connecting");
  playSpeaker(call);

  try {
    const micRequest = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const mic = await micRequest;
    if (currentCall !== call) {
      stopTracks(mic);
      return;
    }
    call.mic = mic;
    void refreshSoundOutputs();
    call.connectionTimer = setTimeout(() => {
      if (currentCall === call) stopCall("Connection timed out. Tap Start to retry.", "error");
    }, 25_000);

    const { signal } = call.abort;
    const session = await fetch(API.session, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sessionOptions),
      signal,
    });
    const { value, error } = await session.json();
    if (!session.ok || !value) throw new Error(error || "Could not start the voice session.");
    if (currentCall !== call) return;

    const peer = new RTCPeerConnection();
    call.peer = peer;
    peer.ontrack = ({ streams, track }) => {
      if (currentCall !== call) return;
      speaker.srcObject = streams[0] || new MediaStream([track]);
      playSpeaker(call);
    };
    peer.onconnectionstatechange = () => {
      if (currentCall !== call) return;
      if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        stopCall("Voice connection lost. Tap Start to reconnect.", "error");
      }
    };
    for (const track of mic.getAudioTracks()) {
      track.enabled = !pushToTalk;
      peer.addTrack(track, mic);
    }

    const channel = peer.createDataChannel(API.channel);
    call.channel = channel;
    channel.onopen = () => {
      if (currentCall !== call) return;
      clearTimeout(call.connectionTimer);
      setStatus(pushToTalk ? "Hold to talk" : "Listening");
      call.ready = true;
      for (const turn of call.history.turns.slice(-CHAT_TURNS)) sendVoiceContext(call, turn);
      void sendInterview(call);
      if (!call.history.turns.length) call.prompts.push({ greeting: true });
      dispatchPrompts(call);
      shareWithCall(call.history);
    };
    channel.onclose = () => {
      if (currentCall === call) stopCall("Voice connection closed. Tap Start to reconnect.", "error");
    };
    channel.onerror = () => {
      if (currentCall === call) stopCall("Voice connection failed. Tap Start to reconnect.", "error");
    };
    channel.onmessage = async ({ data }) => {
      if (currentCall !== call) return;
      try {
        await handleEvent(call, JSON.parse(data));
      } catch (error) {
        if (currentCall === call) setStatus("Could not handle a voice event. " + error.message, "error");
        console.error("Could not handle a Realtime event.", error);
      }
    };

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const answer = await fetch(API.calls, {
      method: "POST",
      body: offer.sdp,
      headers: {
        Authorization: "Bearer " + value,
        "Content-Type": "application/sdp",
      },
      signal,
    });
    const sdp = await answer.text();
    if (!answer.ok) throw new Error("OpenAI rejected the voice connection (" + answer.status + ").");
    if (currentCall === call) await peer.setRemoteDescription({ type: "answer", sdp });
  } catch (error) {
    if (currentCall === call) stopCall(error.message, "error");
  }
}

callButton.addEventListener("click", () => {
  if (!currentCall) void startCall();
  else if (!currentCall.pushToTalk) stopCall();
});
stopVoiceButton.addEventListener("click", () => stopCall());

function beginTalking() {
  const call = currentCall;
  if (!call?.pushToTalk || !call.ready || call.hearingSpeech || call.waitingForResponse || call.toolStatus) return false;
  if (!send(call, { type: EVENT.clearInput })) return false;
  if (call.responseId) send(call, { type: EVENT.cancelResponse, response_id: call.responseId });
  if (call.playing) send(call, { type: EVENT.clearPlayback });
  call.hearingSpeech = true;
  call.talkStarted = performance.now();
  setMicEnabled(call, true);
  callButton.classList.add("recording");
  setStatus("Listening…");
  return true;
}

function endTalking(commit) {
  const call = currentCall;
  if (!call?.pushToTalk || !call.hearingSpeech) return;
  call.hearingSpeech = false;
  setMicEnabled(call, false);
  callButton.classList.remove("recording");

  if (!commit || performance.now() - call.talkStarted < 200) {
    send(call, { type: EVENT.clearInput });
    setStatus("Hold to talk");
    dispatchPrompts(call);
    return;
  }
  if (!send(call, { type: EVENT.commitInput })) return;
  sendCurrentFrame(call);
  requestResponse(call);
}

callButton.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && event.isPrimary && beginTalking()) callButton.setPointerCapture(event.pointerId);
});
callButton.addEventListener("pointerup", (event) => {
  if (callButton.hasPointerCapture(event.pointerId)) endTalking(true);
});
callButton.addEventListener("lostpointercapture", () => endTalking(false));
callButton.addEventListener("keydown", (event) => {
  if (event.key !== " " || !currentCall?.pushToTalk) return;
  event.preventDefault();
  if (!event.repeat) beginTalking();
});
callButton.addEventListener("keyup", (event) => {
  if (event.key !== " " || !currentCall?.pushToTalk) return;
  event.preventDefault();
  endTalking(true);
});
callButton.addEventListener("blur", () => endTalking(false));
window.addEventListener("blur", () => endTalking(false));

const voiceOrb = document.querySelector("#voice-orb");
voiceOrb?.addEventListener("click", () => {
  if (currentCall?.pushToTalk) return;
  callButton.click();
});
voiceOrb?.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && event.isPrimary && beginTalking()) voiceOrb.setPointerCapture(event.pointerId);
});
voiceOrb?.addEventListener("pointerup", (event) => {
  if (voiceOrb.hasPointerCapture(event.pointerId)) endTalking(true);
});
voiceOrb?.addEventListener("lostpointercapture", () => endTalking(false));

audioUnlock.addEventListener("click", () => {
  if (currentCall) playSpeaker(currentCall);
});
soundPicker.addEventListener("change", () => void selectSoundOutput(soundPicker.value));
function startCamera() {
  cameraRequested = true;
  void updateCamera(true);
}
cameraStart.addEventListener("click", startCamera);
cameraToggle.addEventListener("click", () => {
  cameraRequested = !cameraRequested;
  void updateCamera(true);
});
cameraInputs.forEach((input) => input.addEventListener("change", startCamera));
cameraDevice.addEventListener("change", () => {
  rememberCamera(cameraDevice.value);
  void updateCamera();
});
flipCamera.addEventListener("click", () => {
  const settings = camera?.stream?.getVideoTracks()[0]?.getSettings();
  if (mobileCamera) {
    const facing = settings?.facingMode || preferredFacing || "environment";
    preferredFacing = facing === "user" ? "environment" : "user";
    try { localStorage.setItem(FACING_KEY, preferredFacing); } catch {}
    rememberCamera("");
    cameraDevice.value = "";
  } else {
    const devices = Array.from(cameraDevice.options).slice(1);
    const index = devices.findIndex(({ value }) => value === (cameraDeviceId || settings?.deviceId));
    if (devices.length < 2) return;
    const next = devices[(index + 1) % devices.length];
    rememberCamera(next.value);
    cameraDevice.value = next.value;
  }
  void updateCamera();
});
navigator.mediaDevices?.addEventListener("devicechange", refreshCameraDevices);
navigator.mediaDevices?.addEventListener("devicechange", refreshSoundOutputs);
window.addEventListener("pagehide", () => {
  stopCall();
  textRequest?.abort();
  textRequest = null;
  setTextStatus();
  updateSendButton();
  clearTimeout(camera?.timer);
  stopTracks(camera?.stream);
  camera = null;
});
window.addEventListener("pageshow", () => updateCamera());

function loadHistory() {
  try {
    const stored = JSON.parse(localStorage.getItem(HISTORY_KEY));
    return Array.isArray(stored) ? stored.filter((item) => typeof item?.id === "string" && Number.isFinite(Date.parse(new Date(item.startedAt))) && Array.isArray(item.turns)) : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  sessions = sessions.slice(0, MAX_SESSIONS);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(sessions));
  } catch (error) {
    console.warn("Could not save history.", error);
  }
  renderHistory();
}

function newSession() {
  return { id: crypto.randomUUID?.() || String(Date.now()), startedAt: Date.now(), title: "", turns: [] };
}

function recordTurn(session, role, text, { sources, attachments: shared, book, confirm } = {}) {
  if (!session || !text?.trim()) return;
  const turn = {
    role, text: text.trim(), at: Date.now(),
    ...(sources?.length ? { sources } : {}),
    ...(shared?.length ? { attachments: shared } : {}),
    ...(book?.id ? { book: { id: book.id } } : {}),
    ...(confirm === true ? { confirm } : {}),
  };
  if (!session.turns.length) sessions.unshift(session);
  session.turns.push(turn);
  if (!session.title && role === "user") session.title = turn.text.slice(0, 40);
  saveHistory();
  return turn;
}

function sessionHash(session) {
  return "#chat/" + encodeURIComponent(session.id);
}

function selectedSession() {
  return sessions.find((session) => session !== activeConversation && sessionHash(session) === location.hash);
}

function sessionDate(session) {
  return new Date(session.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function showChat() {
  if (selectedSession()) history.back();
  else if (location.hash === "#library" || location.hash.startsWith("#chat/")) location.hash = "chat";
}

function deleteSession(session) {
  if (session === activeConversation) resetConversation();
  if (selectedSession() === session) {
    history.replaceState(null, "", "#chat");
  }
  sessions = sessions.filter((item) => item !== session);
  saveHistory();
  if (!pastChat.hidden && !selectedSession()) syncHistoryView();
}

function syncHistoryView() {
  const session = selectedSession();
  const wasOpen = !pastChat.hidden;
  pastChat.hidden = !session;
  cameraScreen.inert = Boolean(session);
  if (session) {
    pastChatTitle.textContent = session.title || "Conversation";
    pastChatDate.textContent = sessionDate(session);
    pastChatDate.dateTime = new Date(session.startedAt).toISOString();
    pastChatEmpty.hidden = session.turns.length > 0;
    pastChatTurns.replaceChildren(...session.turns.map((turn) => {
      const { row, line } = transcriptRow(turn.role);
      line.textContent = turn.text;
      row.append(...turnDetails(turn));
      return row;
    }));
    pastChatTurns.parentElement.scrollTop = 0;
    pastChatTitle.focus({ preventScroll: true });
  } else if (wasOpen && !chat.hidden) {
    (desktop.matches ? message : openSidebar).focus();
  }
  renderHistory();
}

function renderHistory() {
  const selected = selectedSession();
  historyEmpty.hidden = sessions.length > 0;
  historyList.replaceChildren(...sessions.map((session) => {
    const row = document.createElement("li");
    row.className = "history-entry";
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "history-select";
    const isActive = activeConversation === session;
    const isLive = currentCall?.history === session;
    if (selected === session || (isActive && !selected && location.hash !== "#library")) {
      entry.setAttribute("aria-current", "page");
    }
    const label = document.createElement("span");
    label.className = "history-label";
    const title = document.createElement("strong");
    title.textContent = session.title || "Conversation";
    label.append(title);
    if (isLive) {
      const live = document.createElement("span");
      live.className = "history-live";
      live.textContent = "Live";
      label.append(live);
    }
    const meta = document.createElement("small");
    meta.className = "history-meta";
    meta.textContent = sessionDate(session);
    entry.append(label, meta);
    entry.addEventListener("click", () => {
      setSidebar(false);
      if (isActive) showChat();
      else if (selectedSession()) {
        history.replaceState(history.state, "", sessionHash(session));
        syncHistoryView();
      } else {
        if (location.hash === "#library") history.pushState(null, "", "#chat");
        location.hash = sessionHash(session);
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "icon history-delete";
    remove.setAttribute("aria-label", "Delete " + title.textContent);
    remove.textContent = "×";
    remove.addEventListener("click", () => deleteSession(session));
    row.append(entry, remove);
    return row;
  }));
}

function setSidebar(open) {
  const wasOpen = !backdrop.hidden;
  open = open && !desktop.matches;
  sidebar.hidden = !open && !desktop.matches;
  backdrop.hidden = !open;
  chat.inert = library.inert = open;
  openSidebar.setAttribute("aria-expanded", String(open));
  libraryMenu.setAttribute("aria-expanded", String(open));
  pastChatMenu.setAttribute("aria-expanded", String(open));
  if (open) requestAnimationFrame(() => {
    if (!backdrop.hidden) closeSidebar.focus();
  });
  else if (wasOpen && !desktop.matches) (chat.hidden ? libraryMenu : pastChat.hidden ? openSidebar : pastChatMenu).focus();
}

openSidebar.addEventListener("click", () => setSidebar(true));
pastChatMenu.addEventListener("click", () => setSidebar(true));
backToChat.addEventListener("click", showChat);
pastChatDelete.addEventListener("click", () => {
  const session = selectedSession();
  if (session) deleteSession(session);
});
closeSidebar.addEventListener("click", () => setSidebar(false));
backdrop.addEventListener("click", () => setSidebar(false));
desktop.addEventListener("change", () => setSidebar(false));
sidebar.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setSidebar(false);
});
function resetConversation() {
  stopCall();
  activeConversation = null;
  dropAttachments(attachments);
  textRequest?.abort();
  textRequest = null;
  message.value = "";
  updateSendButton();
  transcript.replaceChildren();
  renderTranscriptState();
  setTextStatus();
  setStatus("", "idle");
}

newChat.addEventListener("click", () => {
  showChat();
  if (!demo) resetConversation();
  renderHistory();
  setSidebar(false);
  if (!chat.hidden && pastChat.hidden) message.focus();
});

suggestions.querySelectorAll("button").forEach((button) => {
  button.addEventListener("click", () => {
    if (demo) return;
    if (button.hasAttribute("data-camera") && !cameraRequested) startCamera();
    message.value = button.dataset.prompt;
    updateSendButton();
    message.focus();
  });
});
message.addEventListener("input", updateSendButton);
message.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (matchMedia("(pointer: coarse)").matches) return;
  event.preventDefault();
  if (!sendButton.disabled) composer.requestSubmit();
});
composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!sendButton.disabled) void sendText(message.value.trim());
});
attachButton.addEventListener("click", () => attachInput.click());
attachInput.addEventListener("change", () => {
  addFiles([...attachInput.files]);
  attachInput.value = "";
  message.focus();
});
composer.addEventListener("dragover", (event) => {
  if (!demo && event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
composer.addEventListener("drop", (event) => {
  if (demo || !event.dataTransfer?.files.length) return;
  event.preventDefault();
  addFiles([...event.dataTransfer.files]);
});

setupLibrary({ chat, setSidebar });
setSidebar(false);

if (selectedSession() && !history.state?.sidekickConversation) {
  const destination = location.hash;
  history.replaceState(null, "", "#chat");
  history.pushState({ sidekickConversation: true }, "", destination);
}
window.addEventListener("hashchange", () => {
  if (selectedSession()) history.replaceState({ sidekickConversation: true }, "");
  syncHistoryView();
});
syncHistoryView();

void updateCamera();
void refreshSoundOutputs();
renderMemories();

if (demo) {
  demoCamera.src = "demo-viewfinder.jpg";
  demoCamera.hidden = false;
  showCameraMessage("");
  setStatus("Demo preview");
  cameraInputs.forEach((input) => { input.disabled = true; });
  callButton.disabled = true;
  attachButton.disabled = true;

  addTranscript("assistant", "What would you like to show me?");
  addTranscript("user", "How much is the chicken rice?");
  addTranscript("assistant", "It’s $4.50. Want me to read the rest of the menu?");
}
