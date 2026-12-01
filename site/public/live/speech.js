import { audioUnlock, currentCall, speaker } from "./transport.js";

// Speech starts about this long after output_audio_buffer.started and ends this long before .stopped (measured over WebRTC).
const SPEECH_LEAD_MS = 200;
const SPEECH_TAIL_MS = 100;
// Milliseconds of speech per output audio token at speed 1, the same on both tiers (measured: 49.9 at 1.0, 58.4 at 0.85).
export const SPEECH_MS_PER_TOKEN = 49.7;
// Received audio energy per ms below this is silence. A silence this long is a pause between clauses, and any silence
// is one while the highlight is holding at a clause's end.
const SPEECH_SILENCE_ENERGY = 0.000002;
const SPEECH_PAUSE_MS = 200;
const SPEECH_POLL_MS = 50;
// A pause re-anchors the highlight only to a clause start this close to the estimate (in characters), and the
// highlight holds at a clause's end until the voice pauses there or the estimate is this far past it.
const SPEECH_SNAP_WEIGHT = 14;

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
export function speechFor(call, response) {
  if (call.speech?.response === response) return call.speech;
  finishSpeech(call);
  call.speech = { response, id: null, startedAt: null, pausedAt: null, tokens: 0, cutMs: null, anchor: { ms: SPEECH_LEAD_MS, weight: 0 }, index: -1, key: "" };
  return call.speech;
}

/** Milliseconds of playback, excluding time the Site spent waiting for a quiet buffer to resume. */
export function speechElapsed(speech, now = performance.now()) {
  return speech.startedAt === null ? -Infinity : (speech.pausedAt ?? now) - speech.startedAt;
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
export function renderSpeech(call) {
  const speech = call.speech;
  const node = speech?.id && call.lines.get(speech.id)?.firstChild;
  if (!speechMarks || node?.nodeType !== Node.TEXT_NODE) return;
  const live = speech.cutMs === null;
  const words = live && (speech.pausedAt !== null || speaker.paused || !audioUnlock.hidden) ? [] : speechWords(node.data);
  const ms = live ? speechElapsed(speech) : speech.cutMs;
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

export function followSpeech(call, speech) {
  if (currentCall !== call || call.speech !== speech || speech.cutMs !== null) return;
  renderSpeech(call);
  requestAnimationFrame(() => followSpeech(call, speech));
}

/** The single incoming audio stream on this peer. */
export async function inboundAudio(peer) {
  const stats = await peer.getStats().catch(() => null);
  if (!stats) return;
  for (const report of stats.values()) {
    if (report.type === "inbound-rtp" && report.kind === "audio") return report;
  }
}

/**
 * Watch the received audio's energy. When the voice starts, or comes back after a pause, it is starting the sentence
 * or clause nearest the estimate, so the estimate is re-anchored there.
 */
export async function listenSpeech(call, speech) {
  let energy = null;
  let silentSince = speech.startedAt;
  while (currentCall === call && call.speech === speech && speech.cutMs === null) {
    const total = (await inboundAudio(call.peer))?.totalAudioEnergy;
    if (typeof total !== "number") return;
    speech.listening = true;
    const now = performance.now();
    if (energy !== null) {
      const voiced = (total - energy.total) / (now - energy.at) > SPEECH_SILENCE_ENERGY;
      if (!voiced) silentSince ??= now;
      else if (silentSince !== null) {
        if (speech.held || silentSince === speech.startedAt || now - silentSince >= SPEECH_PAUSE_MS) resyncSpeech(call, speech, speechElapsed(speech, now) - SPEECH_POLL_MS / 2);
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

/** The words of a cut reply that were heard, as its cut marks show them; null where the marks are not drawn. */
export function heardWords(speech) {
  return speech.cutRange ? speech.cutRange.startContainer.data.slice(0, speech.cutRange.startOffset) : null;
}

/** The reply was heard to the end: clear the marks and learn this voice's pace for the next reply's first seconds. */
export function finishSpeech(call, played = false) {
  const speech = call.speech;
  if (!speech || speech.cutMs !== null) return;
  call.speech = null;
  speechMarks?.word.clear();
  speechMarks?.unspoken.clear();
  const ms = speechElapsed(speech);
  const total = speech.node && speechEnd(speechWords(speech.node.data));
  if (!played || speech.startedAt === null || ms < 1_000 || !total) return;
  call.pace.msPerWeight = (ms - SPEECH_LEAD_MS - SPEECH_TAIL_MS) / total;
}
