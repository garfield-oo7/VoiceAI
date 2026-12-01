import { access, api } from "../auth.js";
import { API, CHAT_TURNS, demo, stopTracks } from "../shared.js";
import { camera, captureFrame, captureScreenFrame, flashShutter, screenFrameSignal, screenJpeg, stopScreen, visualActive, visualChanges } from "../camera.js";
import { renderVoicePill, selectedOptions, voiceShortcuts } from "../settings.js";
import { amendTurn, chatMemory, openConversation, recordTurn } from "../store.js";
import { addFrameThumb, addTranscript, clearAnswerChips, removeLiveRow, renderHistory } from "../ui.js";
import { finishSpeech, followSpeech, heardWords, inboundAudio, listenSpeech, renderSpeech, speechElapsed, speechFor, SPEECH_MS_PER_TOKEN } from "./speech.js";
import { cue, measureLevel, remoteLevel, render, setStatus, startLevels, stopLevels, streamLevel } from "./stage.js";
import { imageBudget, ScreenItem } from "./screen.js";
import { LIVE_MODEL, LiveSession, MIC_SPEECH_LEVEL } from "./live-session.js";
import { runLiveTool, runTool } from "./tools.js";
import {
  audioUnlock, currentCall, EVENT, hasSettings, ITEM, openMic, openPeer, plain, plainError, playSpeaker, refreshSoundOutputs, refuseVoice,
  send, sendConversationItem, setCurrentCall, speaker, voiceRefused, warmSession,
} from "./transport.js";

const MIC_RESUME_DELAY_MS = 400;
/** A report that failed to arrive is sent again after this long. */
const METER_RETRY_SECONDS = 5;
/** A Site call reports in this long before the time the worker would hang it up. */
const METER_LEAD_SECONDS = 20;
const SITE_CALL_VERSION = 1;
/** Why a Site call ended itself after `access.idleEndSeconds` of standby (the worker sets 60). */
const QUIET_ENDED = "Call ended after a minute of quiet. Tap to start again.";
const TAP_PAUSE_MS = 800;
const TAP_GRACE_MS = 30_000;
const UNCONFIRMED_TAP_WAIT_MS = 15_000;
const RESPONSE_WAIT_MS = 45_000;
const RESPONSE_PROGRESS_EVENTS = new Set([
  EVENT.assistantDelta, EVENT.assistantDone, EVENT.playbackStarted, EVENT.playbackStopped, "response.output_audio.delta",
  "response.function_call_arguments.delta", "response.function_call_arguments.done",
]);
/** A mic that takes longer than this to arrive is waiting on the browser's permission prompt. */
const MIC_PROMPT_MS = 300;
/**
 * A voice candidate holds the current turn's reply only while it is saying something: it is dropped after this long
 * with no new caption words (unless its words so far already count), and this long after its speech stops with no caption.
 */
const CANDIDATE_HOLD_MS = 1_200;
/** Before its first caption word a candidate waits longer: the first delta came 0.97 to 1.4 s after speech_started. */
const CANDIDATE_FIRST_WORD_MS = 2_000;
/** Hesitations, and what the transcriber makes of a cough or noise ("you", "Thank you"); none of them asks anything. */
const FILLER_TRANSCRIPTS = new Set([
  "uh", "um", "umm", "uhm", "hmm", "hm", "mm", "mmm", "mhm", "ah", "oh", "eh", "er", "erm", "huh", "you", "thank you", "thanks",
]);
// One-character answers in Chinese, where a lone character is otherwise too likely to be noise.
const SHORT_ANSWERS = new Set(["对", "是", "好", "不", "行"]);
/** How the voice interview's summary starts (the interview instructions ask for this phrase). */
const BOOK_SUMMARY = /here['’]?s what i['’]?ll make/i;
const VOICE_GREETING = 'Say one short greeting. In English, say "Hi! What would you like to talk about?"';
/** Options a live session cannot change: a change reconnects at the next turn boundary. The rest apply at once. */
const RELINK_OPTIONS = ["voice", "model", "pushToTalk"];
const UPDATE_OPTIONS = ["speed", "language", "allowInterrupt"];
/** Phases after which a turn never speaks again. */
const FINISHED = new Set(["done", "dropped", "superseded"]);

/** Chat's hand-off app.js registers at boot: files attached before the call opened go to it. */
const hooks = {};
export function connectCall({ shareWithCall }) {
  Object.assign(hooks, { shareWithCall });
  visualChanges.addEventListener("change", () => {
    if (currentCall && (currentCall.asked.liveBeta || wantedOptions().liveBeta)) applySettings();
  });
}

/** Decode locally. Only an answered turn consumes the screenshot, so a cough cannot discard it. */
export function attachScreenshot(call, file) {
  if (!call || currentCall !== call || !file) return;
  const image = new Image();
  const url = URL.createObjectURL(file);
  image.src = url;
  const screenshot = {};
  call.screenshot = screenshot;
  call.screenshotMessage = "Opening screenshot…";
  screenshot.ready = image.decode().then(() => {
    if (call.screenshot === screenshot) call.screenshotMessage = "Screenshot ready for your next question.";
    return image;
  }, () => {
    if (call.screenshot === screenshot) {
      call.screenshot = null;
      call.screenshotMessage = "Couldn’t read that image. Choose another screenshot.";
    }
    return null;
  }).finally(() => {
    URL.revokeObjectURL(url);
    if (currentCall === call && (call.asked.liveBeta || wantedOptions(call).liveBeta)) applySettings();
    if (currentCall === call) render(call);
  });
  if (call.asked.liveBeta || wantedOptions(call).liveBeta) applySettings();
  render(call);
}

export function hasVisualSource(call = currentCall) {
  return Boolean(camera?.source || call?.screenshot || call?.screenItem?.current);
}

function captureTurnFrame(call, turn) {
  const budget = imageBudget(call.peer?.sctp?.maxMessageSize);
  const screenshot = call.screenshot;
  const frame = { source: screenshot ? "screen" : camera?.source, screenshot, preview: camera, attempt: call.attempt };
  turn.frame = frame;
  try {
    if (screenshot) {
      frame.pending = screenshot.ready.then(image => image && screenJpeg(image, image.naturalWidth, image.naturalHeight, budget));
    } else if (frame.source === "screen") {
      frame.signal = screenFrameSignal();
      frame.pending = captureScreenFrame(budget, frame.signal);
    } else {
      frame.image = captureFrame(budget);
      return;
    }
    frame.pending.then(image => { frame.image = image; }, error => {
      console.warn("Could not capture the screen for this turn.", error);
    }).finally(() => {
      frame.pending = null;
      if (call.turn === turn && turn.frame === frame && !frame.attempt.signal.aborted) step(call);
    });
  } catch (error) {
    console.warn("Could not capture a frame for this turn.", error);
  }
}

/** Return false while the turn's capture is pending. The caller rechecks turn ownership before asking for a reply. */
function sendFrame(call, turn) {
  const captured = turn.frame;
  if (!captured || captured.attempt !== call.attempt || (!captured.screenshot && captured.preview !== camera) ||
      captured.image?.length > imageBudget(call.peer?.sctp?.maxMessageSize)) {
    captureTurnFrame(call, turn);
  }
  const frame = turn.frame;
  if (frame.pending) return false;
  let sent = false;
  if (frame.source === "screen") {
    const valid = frame.screenshot ? call.screenshot === frame.screenshot : frame.signal && frame.signal === screenFrameSignal();
    if (valid && frame.image) {
      sent = call.screenItem.show(frame.image, frame.signal);
      if (sent && frame.screenshot) {
        call.screenshot = null;
        call.screenshotMessage = "";
        if (call.asked.liveBeta || wantedOptions(call).liveBeta) reconcileSettings(call);
      }
    } else {
      call.screenItem.clear();
    }
  } else {
    call.screenItem.clear();
    if (frame.image) sent = sendConversationItem(call, "user", [{ type: ITEM.image, image_url: frame.image }]);
  }
  if (sent) {
    flashShutter();
    turn.frameOut = { image: frame.image, source: frame.source };
    showTurnFrame(call, turn);
  }
  return true;
}

/** Put the frame a turn sent under its row; a push-to-talk row can appear after its frame went out. */
function showTurnFrame(call, turn) {
  const row = turn?.frameOut && (turn.row ?? call.lines.get(turn.userItemId)?.parentElement);
  if (row) addFrameThumb(row, turn.frameOut.image, turn.frameOut.source);
}

/**
 * Whether a caption asks for a reply: anything but a filler, so short words count ("Hi", "Why?", "Bye"). A lone letter
 * or Chinese character does not, unless it is an answer. In a book interview any real word can be an answer ("Mia",
 * "6", "Dad"), so only fillers are dropped.
 */
export function isSpeechRequest(text, { interview = false } = {}) {
  const words = text?.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const said = words.join(" ");
  if (!said || FILLER_TRANSCRIPTS.has(said)) return false;
  if (interview || SHORT_ANSWERS.has(said) || words.length >= 2 || /^\p{N}+$/u.test(said)) return true;
  return [...said].length >= 2;
}

/** Give a live voice call the book interview as a system message, so it asks the questions out loud. */
export async function sendInterview(call) {
  const book = call.conversation.book;
  if (!book?.looked) return;
  if (call.live) {
    reconcileSettings(call);
    return;
  }
  const { signal } = call.attempt;
  try {
    const response = await api(`${API.interview}/${encodeURIComponent(book.id)}`, { signal });
    if (!response.ok) return;
    const { instructions } = await response.json();
    if (!signal.aborted) sendConversationItem(call, "system", [{ type: ITEM.text, text: instructions }]);
  } catch (error) {
    if (!signal.aborted) console.warn("Could not send the book interview to the voice call.", error);
  }
}

export function sendVoiceContext(call, turn) {
  if (call.live) return false;
  const { role, text } = turn;
  const sent = sendConversationItem(call, role, [{ type: role === "user" ? ITEM.text : ITEM.assistantText, text }]);
  if (sent) chatMemory?.trackReplay([turn], call.memorySources);
  return sent;
}

function sendToolOutput(call, callId, output) {
  send(call, { type: EVENT.createItem, item: { type: ITEM.toolOutput, call_id: callId, output: JSON.stringify(output) } });
}

/** Only this writes the mic track: muted by the user, guarded while Sidekick speaks, or (push to talk) not held. */
function applyMic(call) {
  const { ptt, held, userMuted, echoGuard } = call.mic;
  for (const track of call.micStream?.getAudioTracks() ?? []) track.enabled = !call.handoffMuted && !userMuted && !echoGuard && (!ptt || held);
}

function newTurn(call, origin) {
  const spoken = origin === "voice" || origin === "ptt";
  return {
    id: call.turnSeq++, origin, phase: spoken ? "hearing" : "settling", userItemId: null, userText: "", caption: "",
    stopped: !spoken, owes: !spoken, frame: undefined, frameSent: false, tools: new Map(), abort: new AbortController(), sources: null,
  };
}

function unfinished(turn) {
  return Boolean(turn) && !FINISHED.has(turn.phase);
}

function heardSpeech(call, text) {
  return isSpeechRequest(text, { interview: Boolean(call.conversation.book?.looked) });
}

/** A greeting or shared files: answered after the current turn, never over it. */
export function queueTurn(call, origin) {
  call.queue = call.queue.filter((turn) => turn.origin !== "resume");
  call.queue.push(newTurn(call, origin));
  step(call);
}

/** Make `turn` the one turn allowed to speak, stopping the one before it. */
function accept(call, turn) {
  clearTimeout(turn.holdTimer);
  if (call.heard === turn) call.heard = null;
  call.notice = null;
  if (call.turn === turn) return;
  supersede(call, call.turn);
  // A finished turn's reply can still be playing, so this runs whatever phase the old turn is in.
  interrupt(call);
  call.turn = turn;
}

function supersede(call, turn) {
  if (!unfinished(turn)) return;
  Object.assign(turn, { phase: "superseded", owes: false, frame: null });
  turn.abort.abort();
  for (const tool of turn.tools.values()) if (tool.state === "running") tool.state = "cancelled";
  flushTools(call, turn);
}

/**
 * The only client interrupt: cancel the active response and drop the audio still queued to play. Each is sent once.
 * Clearing the buffer makes the server truncate the reply where playback stopped (conversation.item.truncated, probed
 * 2026-12-01), so the model remembers only what was heard and B1's cut marks follow that event; no client truncate.
 * Both responses go in `call.cancelled`: audio the server still starts for one of them is never played.
 */
export function interrupt(call) {
  if (call.live) {
    call.live.interrupt();
    speaker.muted = true;
    call.mic.echoGuard = false;
    applyMic(call);
    return;
  }
  // The clear goes first: the server answers it sooner, and the audio is what the user hears. Its answer takes a
  // network round trip (about 170 ms), so the speaker is silenced at once until the buffer reports it is cleared.
  if (call.output && !call.output.cleared) {
    call.output.cleared = true;
    call.cancelled.add(call.output.responseId);
    speaker.muted = true;
    send(call, { type: EVENT.clearPlayback });
  }
  if (call.response && !call.response.cancelled) {
    call.response.cancelled = true;
    if (call.response.id) call.cancelled.add(call.response.id);
    send(call, { type: EVENT.cancelResponse, ...(call.response.id ? { response_id: call.response.id } : {}) });
    // Audio made before the cancel lands still starts playing (843 ms measured): drop it from the buffer too.
    if (!call.output) send(call, { type: EVENT.clearPlayback });
  }
}

/** A tap on the orb while Sidekick is busy: stop its turn (a lookup included) and whatever it is saying, then listen. */
export function stopSidekick() {
  const call = currentCall;
  if (!call) return;
  supersede(call, call.turn);
  interrupt(call);
  step(call);
}

/** Mute: the call stays up and nothing the mic hears reaches Sidekick. */
export function setMuted(muted) {
  const call = currentCall;
  if (!call) return;
  if (muted && call.mic.held) release(call, false);
  call.mic.userMuted = muted;
  call.live?.mute(muted);
  applyMic(call);
  if (!muted) cue("listen");
  step(call);
}

function drop(call, turn) {
  if (!unfinished(turn)) return;
  clearTimeout(turn.holdTimer);
  Object.assign(turn, { phase: "dropped", owes: false, frame: null });
  if (call.heard === turn) call.heard = null;
  removeLiveRow(call.lines, turn.userItemId);
}

/**
 * (Re)start the candidate's hold timer. One still talking holds while its words so far do not count; one that has
 * stopped always holds, until it settles (a lone streamed word waits for its final caption, which may never come).
 */
function holdCandidate(call, turn) {
  clearTimeout(turn.holdTimer);
  if (call.heard !== turn || (!turn.stopped && heardSpeech(call, turn.caption))) return;
  turn.holdTimer = setTimeout(() => {
    if (call.heard !== turn) return;
    drop(call, turn);
    step(call);
  }, turn.caption || turn.stopped ? CANDIDATE_HOLD_MS : CANDIDATE_FIRST_WORD_MS);
}

/**
 * What a candidate has said so far: its final caption, or the words streamed before it from two words on. A lone
 * streamed word waits for the final caption, because it can still become a filler ("Thank" of "Thank you").
 */
function saidSoFar(turn) {
  if (turn.userText) return turn.userText;
  return (turn.caption.match(/[\p{L}\p{M}\p{N}]+/gu)?.length ?? 0) >= 2 ? turn.caption : "";
}

/**
 * A voice candidate that has stopped and said something real now owes a reply, and is accepted. The streamed words
 * count, so a reply is asked for at speech_stopped instead of waiting about 0.6 s for the final caption.
 */
function settle(call, turn) {
  if (turn.origin !== "voice" || call.heard !== turn || !turn.stopped || !heardSpeech(call, saidSoFar(turn))) return;
  turn.owes = true;
  accept(call, turn);
  if (!turn.record) recordUser(call, turn, saidSoFar(turn));
}

/**
 * Keep the user's words of a voice turn on the record: from the moment it is accepted (the streamed words), so a
 * reconnect replays the question, then as its final caption. Empty text takes the record away, as its row goes.
 */
function recordUser(call, turn, text) {
  if (turn.record) amendTurn(call.conversation, turn.record, text, { finalized: !!turn.userText });
  else turn.record = recordTurn(call.conversation, "user", text, { provisional: !turn.userText });
  if (!text.trim()) turn.record = null;
}

/**
 * A dropped candidate heard again (more words, or its final caption). It comes back only while no newer turn has been
 * accepted: once one has, the dropped candidate is behind it and never takes the reply back.
 */
function revive(call, turn, phase) {
  if (turn.origin !== "voice" || turn.phase !== "dropped" || (call.turn && call.turn.id > turn.id)) return false;
  turn.phase = phase;
  return true;
}

/** The only sender of response.create. */
function maybeRespond(call, backend) {
  if (backend) {
    const id = `backend_${++call.creates}`;
    return backend({ type: EVENT.createResponse, event_id: id }) && id;
  }
  if (call.link !== "live") return;
  if (call.live) {
    if (call.relinkWanted || call.live.phase !== "active" || call.live.jobs.busy || call.live.silenced) return;
    if (call.pendingText.length) {
      call.queue = call.queue.filter(turn => turn.origin !== "resume");
      for (const { record } of call.pendingText.splice(0)) {
        send(call, { type: "response.item.create", event_id: crypto.randomUUID(), item: { type: "message", role: "user",
          content: [{ type: "input_text", text: record.text }] } });
      }
      call.live.waiting = true;
      call.live.changedAt = performance.now();
      call.live.jobs.request();
    } else if (call.queue.length) {
      const origin = call.queue.shift().origin;
      send(call, { type: "session.commentary.append", delegation_id: null,
        content: origin === "share" ? "Begin the interview about the attached files now." : "Answer the user's last unanswered request." });
    }
    return;
  }
  if (!call.relinkWanted && call.pendingText.length) {
    const batch = call.pendingText.splice(0);
    for (const { record } of batch.slice(0, -1)) sendVoiceContext(call, record);
    const { record, row } = batch.at(-1);
    sendTyped(call, record, row);
    return;
  }
  if (!unfinished(call.turn) && call.queue.length && !call.output?.playing) call.turn = call.queue.shift();
  const turn = call.turn;
  if (!unfinished(turn) || !turn.owes || call.response || call.heard) return;
  if ([...turn.tools.values()].some(({ state }) => state === "running")) return;
  if ((turn.origin === "voice" || turn.origin === "ptt" || turn.origin === "typed") && !turn.frameSent) {
    if (hasVisualSource(call) && !sendFrame(call, turn)) return;
    turn.frame = null;
    turn.frameSent = true;
  }
  const eventId = `turn_${turn.id}_${++call.creates}`;
  const response = { metadata: { turn: String(turn.id) }, ...(turn.origin === "greeting" ? { instructions: VOICE_GREETING } : {}) };
  if (!send(call, { type: EVENT.createResponse, event_id: eventId, response })) return;
  call.response = { id: null, turn, eventId, cancelled: false, sentAt: performance.now() };
  Object.assign(turn, { owes: false, phase: "thinking" });
}

/** Nothing is being said, heard or answered: a reconnect here loses nothing. */
function quiet(call, { pendingSpeech = false } = {}) {
  return !unfinished(call.turn) && !call.queue.length && !call.response && !call.output?.playing &&
    (pendingSpeech || !call.heard) && !call.mic.held;
}

function atBoundary(call) {
  if (call.live) return call.link === "live" && call.live.boundary();
  return call.link === "live" && quiet(call);
}

/** After every transition: send what is owed, reconnect for a settings change at a boundary, then redraw. */
function step(call) {
  if (currentCall !== call) return;
  maybeRespond(call);
  if (call.relinkWanted && atBoundary(call)) void relink(call);
  show(call);
}

/** Redraw after a transition and keep the standby count: every transition in this file ends here. */
function show(call) {
  render(call);
  watchTurnDeadline(call);
  watchStandby(call);
}

/**
 * On the Site, a call in standby for `access.idleEndSeconds` ends. Standby is atBoundary: nothing said, heard, held,
 * typed or answered, and no audio playing; muted or not, camera on or not. The count starts when standby does, keeps
 * running through events that leave it in standby, and starts again after anything else (or a keystroke, `stirred`).
 */
function watchStandby(call, { stirred = false } = {}) {
  const seconds = access.idleEndSeconds;
  if (!seconds) return;
  const eligible = currentCall === call && (call.link === "live" || call.settingsReconnect);
  const standing = eligible && quiet(call);
  if (standing && call.standbyTimer && !stirred) return;
  clearTimeout(call.standbyTimer);
  call.standbyTimer = null;
  if (stirred || !eligible || !quiet(call, { pendingSpeech: true })) call.standbyDeadline = null;
  // A candidate holds the timer until we know whether the sound was speech.
  // Dropping it resumes the old deadline. An accepted turn clears it as activity.
  if (!standing) return;
  const now = performance.now();
  call.standbyDeadline ??= now + seconds * 1000;
  call.standbyTimer = setTimeout(() => {
    call.standbyTimer = null;
    // An unconfirmed buffer stop needs one last energy sample at the deadline.
    if (currentCall === call && quiet(call) && !call.output) stopCall(QUIET_ENDED);
  }, Math.max(0, call.standbyDeadline - now));
}

/** Typing in the composer during a call is activity: the standby count starts again. */
export function stirCall() {
  if (currentCall) watchStandby(currentCall, { stirred: true });
}

/** Take on options the session now runs with: the pace B1's highlight follows, and the echo guard if audio is playing. */
function adopt(call, options) {
  const speed = call.options.speed;
  Object.assign(call.options, options);
  if (call.options.speed !== speed) {
    call.pace.msPerWeight *= speed / call.options.speed;
    call.pace.msPerToken = SPEECH_MS_PER_TOKEN / call.options.speed;
  }
  const guard = Boolean(call.output?.playing) && !call.options.allowInterrupt && !call.mic.ptt;
  if (guard !== call.mic.echoGuard) {
    clearTimeout(call.micResumeTimer);
    call.mic.echoGuard = guard;
    applyMic(call);
  }
  renderVoicePill();
}

/** A settings change during a call: pace, language and interrupt mode go out now; voice, model and mode reconnect. */
export function applySettings() {
  const call = currentCall;
  if (!call) return warmCall();
  reconcileSettings(call);
  renderVoicePill();
  step(call);
}

/**
 * Bring the session to the options selected now. It runs on a change, when a session opens (a change made while
 * connecting) and after each update is acknowledged (a change made while one was in flight), so the last choice wins.
 * A voice, model or mode change is measured against what the session was asked for (`call.asked`), not what it runs:
 * a server that falls back (Fast to Best) is not a change, and the call stays on what it got, which the pill shows.
 */
function wantedOptions(call = currentCall) {
  return selectedOptions(visualActive || Boolean(call?.screenshot));
}

function reconcileSettings(call) {
  const wanted = wantedOptions(call);
  call.hybridChange = Boolean(wanted.liveBeta || call.asked.liveBeta);
  call.relinkWanted = RELINK_OPTIONS.some((key) => wanted[key] !== call.asked[key]);
  if (call.live) {
    const book = call.conversation.book;
    call.relinkWanted ||= (book?.looked ? book.id : null) !== call.liveBook ||
      ["speed", "language"].some(key => wanted[key] !== call.asked[key]);
    if (wanted.allowInterrupt !== call.options.allowInterrupt) {
      call.options.allowInterrupt = wanted.allowInterrupt;
      call.mic.echoGuard = Boolean(call.live.speaking && !wanted.allowInterrupt);
      applyMic(call);
    }
    return;
  }
  if (call.relinkWanted || call.link !== "live" || call.updating) return;
  if (UPDATE_OPTIONS.some((key) => wanted[key] !== call.options[key])) void updateSession(call, wanted);
}

/** One update at a time, for the session it was asked on: a reconnect drops it (relink clears `call.updating`). */
async function updateSession(call, wanted) {
  const update = {
    options: { ...wanted, voice: call.options.voice, model: call.options.model, pushToTalk: call.options.pushToTalk },
    eventId: `settings_${++call.creates}`,
    sent: false,
  };
  call.updating = update;
  try {
    const response = await api(API.sessionConfig, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update.options),
      signal: call.abort.signal,
    });
    // A server without this route (the public site build) keeps the session as it is; the pill keeps showing that.
    if (response.ok) {
      const { session } = await response.json();
      if (call.updating === update && send(call, { type: EVENT.updateSession, event_id: update.eventId, session })) {
        update.sent = true;
        return;
      }
    }
  } catch (error) {
    if (!call.abort.signal.aborted) console.warn("Could not change the voice settings.", error);
  }
  if (call.updating === update) call.updating = null;
}

/**
 * What the history keeps of a reply: all of it; of a cut one (stopped, or talked over) only the words heard before the
 * cut (B1's cut marks), or nothing when the cut cannot be placed; and nothing of a stopped one that never played.
 */
function keptText(call, responseId, transcript) {
  const speech = call.speech?.response === responseId ? call.speech : null;
  if (speech && speech.cutMs !== null) return heardWords(speech) ?? "";
  if (call.cancelled.has(responseId) && (speech?.startedAt ?? null) === null) return "";
  return transcript;
}

/** A reply cut or stopped after its turn was recorded: trim the record to what was heard, so a reconnect replays only that. */
function keepHeard(call, responseId) {
  const reply = call.reply;
  if (reply?.responseId !== responseId || !reply.record) return;
  const text = keptText(call, responseId, reply.record.text);
  if (text === reply.record.text) return;
  amendTurn(call.conversation, reply.record, text);
  if (!text) reply.record = null;
}

/**
 * Run a tool call: a lookup as soon as its arguments are complete, while its response (the "Let me check" preamble)
 * may still be going, the others at response.done. Its output goes out from flushTools.
 */
function startTool(call, turn, item) {
  if (turn.tools.has(item.call_id)) return;
  const tool = { name: item.name, state: "running", output: null, responseId: call.response?.id ?? null, sent: false };
  turn.tools.set(item.call_id, tool);
  if (item.name === "lookup_current_info") turn.phase = "searching";
  void runTool(call, turn, item).then((output) => {
    if (tool.state !== "running") return;
    Object.assign(tool, { state: "done", output });
    noteResponseProgress(call, tool.responseId);
    flushTools(call, turn);
    step(call);
  });
}

/**
 * Send each finished tool call's output once, after the response that made the call is over (an output sent while
 * it runs could name an item it never completes). Every call gets one, so the conversation stays valid: a stopped
 * one says "cancelled". A live turn whose calls all have outputs now owes its reply.
 */
function flushTools(call, turn) {
  let flushed = false;
  for (const [callId, tool] of turn.tools) {
    if (tool.sent || tool.state === "running" || (tool.responseId && call.response?.id === tool.responseId)) continue;
    tool.sent = true;
    flushed = true;
    sendToolOutput(call, callId, tool.state === "done" ? tool.output : { error: "cancelled" });
  }
  if (flushed && unfinished(turn) && [...turn.tools.values()].every(({ sent }) => sent)) {
    Object.assign(turn, { owes: true, phase: "thinking" });
  }
}

function finishResponse(call, response) {
  const mine = call.response?.id === response.id ? call.response : null;
  if (mine) call.response = null;
  if (response.status === "failed" || response.status === "incomplete") {
    call.notice = response.status_details?.error?.message || "Sidekick's response was interrupted.";
  }
  const turn = mine?.turn;
  const calls = (response.output ?? []).filter((item) => item.type === ITEM.toolCall && item.status !== "incomplete");
  if (response.status === "completed" && unfinished(turn)) {
    // Calls whose arguments-complete event was missed start now.
    for (const item of calls) startTool(call, turn, item);
    if (!calls.length) turn.phase = "done";
  } else {
    for (const { call_id } of calls) if (!turn?.tools.has(call_id)) sendToolOutput(call, call_id, { error: "cancelled" });
    if (unfinished(turn)) {
      // The response stopped short, so the tools it started are not waited for.
      turn.phase = "done";
      turn.abort.abort();
      for (const tool of turn.tools.values()) if (tool.state === "running") tool.state = "cancelled";
    }
  }
  if (turn) flushTools(call, turn);
}

function guardPlayback(call, playing) {
  if (playing && !call.options.allowInterrupt && !call.mic.ptt) {
    clearTimeout(call.micResumeTimer);
    call.mic.echoGuard = true;
    applyMic(call);
  } else if (!playing && call.mic.echoGuard) {
    clearTimeout(call.micResumeTimer);
    call.micResumeTimer = setTimeout(() => {
      call.mic.echoGuard = false;
      applyMic(call);
      step(call);
    }, MIC_RESUME_DELAY_MS);
  }
}

/** Audio energy is progress during generation. After completion, silence recovers a missing playback stop. */
async function watchPlayback(call, output) {
  if (!access.voiceRelay) return;
  const peer = call.peer;
  const current = () => currentCall === call && call.peer === peer && call.output === output;
  let lastAudio = performance.now();
  let previousEnergy, sampledAt = lastAudio;
  while (current()) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!current()) return;
    const stats = await inboundAudio(peer);
    if (!current()) return;
    const now = performance.now();
    const energy = stats?.totalAudioEnergy;
    const level = stats?.audioLevel ?? (energy === undefined ? remoteLevel() : undefined);
    // Use the same -60 dB silence floor as the level meter. Cumulative energy integrates squared amplitude in seconds.
    let playing;
    if (typeof energy === "number") playing = previousEnergy === undefined || energy - previousEnergy > 1e-6 * (now - sampledAt) / 1000;
    else if (typeof level === "number") playing = level > 0.001;
    else playing = peer.getReceivers?.().some(({ track }) => track?.kind === "audio" && track.readyState === "live" && !track.muted);
    previousEnergy = energy;
    sampledAt = now;
    if (playing) {
      lastAudio = now;
      if (!output.cleared && (typeof energy === "number" || typeof level === "number") && call.response?.turn === output.turn) {
        // A lookup preamble and answer can share one uninterrupted playback buffer.
        noteResponseProgress(call, call.response?.id);
      }
    }
    if (!output.completed) continue;
    // Silence allows standby. Only a buffer event retires this output, so later audio can wake it.
    const audible = now - lastAudio < 5000;
    if (output.playing !== audible) {
      output.playing = audible;
      const speech = call.speech;
      if (speech?.response === output.responseId && speech.startedAt !== null && speech.cutMs === null) {
        if (!audible) {
          speech.pausedAt = lastAudio;
          speech.index = -1;
        } else if (speech.pausedAt !== null) {
          speech.startedAt += now - speech.pausedAt;
          speech.pausedAt = null;
        }
        renderSpeech(call);
      }
      guardPlayback(call, audible);
      step(call);
    } else if (!audible && call.standbyDeadline != null && now >= call.standbyDeadline && quiet(call)) {
      stopCall(QUIET_ENDED);
    }
  }
}

function noteResponseProgress(call, id) {
  if (access.voiceRelay && id && call.response?.id === id) call.response.progressAt = performance.now();
}

function handleEvent(call, event) {
  if (RESPONSE_PROGRESS_EVENTS.has(event.type) || event.item?.type === ITEM.toolCall) {
    noteResponseProgress(call, event.response_id);
  }
  switch (event.type) {
    case EVENT.speechStarted: {
      if (call.mic.echoGuard) {
        call.mic.guardedItems.add(event.item_id);
        break;
      }
      drop(call, call.heard);
      const turn = newTurn(call, "voice");
      turn.userItemId = event.item_id;
      call.items.set(event.item_id, turn);
      call.heard = turn;
      call.notice = null;
      holdCandidate(call, turn);
      break;
    }
    case EVENT.speechStopped: {
      const turn = call.items.get(event.item_id);
      if (call.mic.guardedItems.has(event.item_id) || turn?.origin !== "voice" || turn.stopped) break;
      turn.stopped = true;
      if (turn.phase === "hearing") turn.phase = "settling";
      captureTurnFrame(call, turn);
      settle(call, turn);
      holdCandidate(call, turn);
      break;
    }
    case EVENT.committed: {
      // Push to talk: the item is the oldest release still waiting for one (a second press can come before it).
      const turn = call.commits.shift();
      if (turn) {
        turn.userItemId = event.item_id;
        call.items.set(event.item_id, turn);
      }
      break;
    }
    case EVENT.userDelta: {
      // The words stream in while the user speaks: show them at once, and keep the candidate's hold while they come.
      const turn = call.items.get(event.item_id);
      if (!turn || !event.delta || call.mic.guardedItems.has(event.item_id)) break;
      turn.caption += event.delta;
      // Words while the speech is still going: a candidate dropped for its silence is being heard again.
      if (!turn.stopped && !call.heard && revive(call, turn, "hearing")) call.heard = turn;
      const row = call.lines.get(event.item_id)?.parentElement;
      // A dropped candidate shows no row unless its final caption counts ("Um." would flash under the answer).
      if (turn.phase !== "dropped" && (!row || row.hasAttribute("data-live"))) {
        addTranscript("user", event.delta, { lines: call.lines, id: event.item_id, append: true, partial: true });
        showTurnFrame(call, turn);
      }
      holdCandidate(call, turn);
      settle(call, turn);
      break;
    }
    case EVENT.userDone: {
      if (!access.voiceRelay && event.usage) console.debug("Voice transcription usage", { item: event.item_id, usage: event.usage });
      if (call.mic.guardedItems.delete(event.item_id)) break;
      let turn = call.items.get(event.item_id);
      const real = heardSpeech(call, event.transcript);
      if (!turn && !call.mic.ptt && real) {
        // A caption with no candidate (its speech_started was missed): treat it as speech that has stopped.
        turn = Object.assign(newTurn(call, "voice"), { userItemId: event.item_id, stopped: true, phase: "settling" });
        call.items.set(event.item_id, turn);
        if (!call.heard) call.heard = turn;
      }
      if (!turn) break;
      turn.userText = event.transcript;
      if (!real) {
        if (call.heard === turn) drop(call, turn);
        removeLiveRow(call.lines, event.item_id);
        recordUser(call, turn, "");
        break;
      }
      // The words are final and count: the candidate now waits only for its speech to stop, not on its hold.
      clearTimeout(turn.holdTimer);
      clearAnswerChips();
      addTranscript("user", event.transcript, { lines: call.lines, id: event.item_id });
      showTurnFrame(call, turn);
      recordUser(call, turn, event.transcript);
      // A caption later than the candidate's wait still counts, unless a newer turn was accepted meanwhile. When a
      // newer candidate (a cough) dropped it, it is accepted now, and the newer one still holds its reply until that
      // one counts too or is dropped.
      if (revive(call, turn, "settling")) {
        if (call.heard) {
          turn.owes = true;
          accept(call, turn);
        } else call.heard = turn;
      }
      settle(call, turn);
      break;
    }
    case EVENT.userFailed: {
      if (call.mic.guardedItems.delete(event.item_id)) break;
      const turn = call.items.get(event.item_id);
      if (call.heard === turn) drop(call, turn);
      removeLiveRow(call.lines, event.item_id);
      if (turn) recordUser(call, turn, "");
      break;
    }
    case EVENT.assistantDelta:
      addTranscript("assistant", event.delta, { lines: call.lines, id: event.item_id, append: true });
      speechFor(call, event.response_id).id = event.item_id;
      renderSpeech(call);
      break;
    case EVENT.assistantDone: {
      const turn = call.response?.id === event.response_id ? call.response.turn : null;
      const sources = turn?.sources;
      if (turn) turn.sources = null;
      addTranscript("assistant", event.transcript, { lines: call.lines, id: event.item_id, sources });
      // The final text is a new node: place the marks (and a cut made earlier) on it before reading what was heard.
      renderSpeech(call);
      const record = recordTurn(call.conversation, "assistant", keptText(call, event.response_id, event.transcript), {
        sources, memorySources: call.memorySources,
      });
      call.reply = { responseId: event.response_id, record };
      call.interview.spoken += 1;
      if (BOOK_SUMMARY.test(event.transcript)) call.interview.summarized = true;
      break;
    }
    case EVENT.playbackStarted: {
      if (call.cancelled.has(event.response_id)) {
        // A reply already stopped: it stays silent, its audio is dropped, and it changes no state.
        if (!call.output) {
          speaker.muted = true;
          send(call, { type: EVENT.clearPlayback });
        }
        keepHeard(call, event.response_id);
        break;
      }
      speaker.muted = false;
      call.output = {
        responseId: event.response_id, playing: true, completed: call.completedResponse === event.response_id,
        turn: call.response?.id === event.response_id ? call.response.turn : call.turn,
      };
      guardPlayback(call, true);
      const speech = speechFor(call, event.response_id);
      speech.startedAt = performance.now();
      speech.pausedAt = null;
      followSpeech(call, speech);
      void listenSpeech(call, speech);
      void watchPlayback(call, call.output);
      break;
    }
    case EVENT.playbackStopped:
    case EVENT.playbackCleared:
      // The end of a stopped reply's audio that never became the output leaves the playing reply alone. Any other stop
      // ends the output: when a tool's answer follows its "Let me check" without a gap, the server sends one started
      // (for the preamble) and one stopped (for the answer).
      if (call.output && call.output.responseId !== event.response_id && call.cancelled.has(event.response_id)) break;
      call.output = null;
      speaker.muted = false;
      guardPlayback(call, false);
      if (call.speech?.response === event.response_id) {
        if (event.type === EVENT.playbackStopped) finishSpeech(call, true);
        else if (call.speech.startedAt !== null) {
          call.speech.cutMs = speechElapsed(call.speech);
          renderSpeech(call);
          keepHeard(call, event.response_id);
        }
      }
      break;
    case EVENT.sessionCreated:
      // On the Site the call's settings usually arrive in its first session.updated; session.created shows the defaults.
      if (!access.voiceRelay || hasSettings(event)) adoptSession(call, event.session);
      break;
    case EVENT.sessionUpdated:
      if (!call.updating?.sent) {
        if (access.voiceRelay) adoptSession(call, event.session);
        break;
      }
      adopt(call, call.updating.options);
      call.updating = null;
      reconcileSettings(call);
      break;
    case EVENT.responseCreated: {
      const pending = call.response;
      const turnId = event.response.metadata?.turn;
      if (pending && !pending.id && (turnId === undefined || turnId === String(pending.turn.id))) {
        pending.id = event.response.id;
        noteResponseProgress(call, pending.id);
        if (pending.cancelled) call.cancelled.add(pending.id);
      }
      break;
    }
    case EVENT.truncated:
      if (call.speech?.id === event.item_id) {
        call.speech.cutMs = event.audio_end_ms;
        renderSpeech(call);
        keepHeard(call, call.speech.response);
      }
      break;
    case EVENT.outputItemDone: {
      // Only a lookup starts early: the others are quick, and create_book and save_memory should not act for a
      // response that is then cancelled.
      const { item } = event;
      const turn = call.response?.id === event.response_id ? call.response.turn : null;
      if (item?.type === ITEM.toolCall && item.name === "lookup_current_info" && item.status === "completed" && unfinished(turn)) {
        startTool(call, turn, item);
      }
      break;
    }
    case EVENT.responseDone: {
      call.completedResponse = event.response.id;
      if (call.output?.responseId === event.response.id) call.output.completed = true;
      if (!access.voiceRelay && event.response.usage) console.debug("Voice usage", {
        model: call.options.model, response: event.response.id, usage: event.response.usage,
      });
      const usage = event.response.usage?.input_token_details;
      if (usage?.image_tokens !== undefined) {
        console.debug("Realtime image tokens", { turn: event.response.metadata?.turn, imageTokens: usage.image_tokens });
      }
      if (call.speech?.response === event.response.id) {
        call.speech.tokens = event.response.usage?.output_token_details?.audio_tokens ?? 0;
        // A reply cancelled before its audio started is never played, so it never gets a stop to clear its marks.
        if (call.speech.startedAt === null && event.response.status !== "completed") finishSpeech(call);
      }
      keepHeard(call, event.response.id);
      finishResponse(call, event.response);
      break;
    }
    case "conversation.item.deleted":
      call.screenItem.forget(event.item_id);
      break;
    case EVENT.error: {
      const error = event.error;
      call.screenItem.forget(error?.event_id);
      // Our own cancel can race the response's end; that is not worth showing.
      if (error?.code === "response_cancel_not_active") break;
      if (error?.event_id && error.event_id === call.updating?.eventId) call.updating = null;
      if (call.response && !call.response.id && error?.event_id === call.response.eventId) {
        const { turn } = call.response;
        call.response = null;
        if (unfinished(turn)) turn.phase = "done";
      }
      call.notice = error?.message || "OpenAI Realtime error";
      console.error("Realtime error:", error);
      break;
    }
    default:
      break;
  }
}

export function stopCall(message = "Stopped", state = "idle", { retry = false } = {}) {
  const call = currentCall;
  if (!call) return;
  const live = call.live;
  const { channel, peer } = call;
  setCurrentCall(null);
  if (live) {
    settleLiveCaptions(call, live, true);
    clearInterval(live.timer);
    call.handoffMuted = true;
    applyMic(call);
    if (channel?.readyState === "open") {
      channel.onmessage = ({ data }) => receiveLive(call, live, data);
      live.jobs.cancel();
      void endLive(live).finally(() => { channel.close(); peer.close(); });
    }
  }
  stopScreen();
  call.link = "ended";
  call.abort.abort();
  call.attempt.abort();
  call.turn?.abort.abort();
  clearTimeout(call.heard?.holdTimer);
  for (const id of [...call.lines.keys()]) removeLiveRow(call.lines, id);
  finishSpeech(call);
  clearTimeout(call.micResumeTimer);
  clearTimeout(call.turnDeadline?.timer);
  clearTimeout(call.standbyTimer);
  if (!live || channel?.readyState !== "open") {
    channel?.close();
    peer?.close();
  }
  stopTracks(call.micStream);
  stopLevels();
  speaker.pause();
  speaker.muted = false;
  speaker.srcObject = null;
  audioUnlock.hidden = true;
  cue("end");
  renderHistory();
  setStatus(message, state, { retry });
  warmCall();
}

/** With no call live, mint the next call's session ahead for the options selected now, so Start skips that wait. */
export function warmCall() {
  if (currentCall || demo || document.visibilityState !== "visible") return;
  if (navigator.mediaDevices?.getUserMedia && window.RTCPeerConnection) warmSession(wantedOptions());
}

/** Conversations whose call failed while it still owed a reply (typed while reconnecting): Retry answers them. */
const owing = new WeakSet();

/** A call that could not start or went on failing: say why in plain words, with Retry. */
function failCall(call, error) {
  if (currentCall !== call) return;
  if ((unfinished(call.turn) && call.turn.owes) || call.queue.length || call.pendingText.length || call.live?.waiting) owing.add(call.conversation);
  console.warn("Voice call failed.", error);
  stopCall(plainError(error), "error", { retry: !error?.final });
}

/**
 * Keep a call the Site opened going (`grant` is /session's answer: the call's id and how many seconds it runs without
 * a report). The page reports in a little before that time runs out, and each answer gives the time again. The call
 * ends when that time passes without a fresh answer, or when the server says it is over (the week closed or paused,
 * or the call hung up). Each connection meters its own call; a reconnect hangs up the old one and starts a new one.
 */
function meter(call, attempt, { call: id, paidSeconds }) {
  if (attempt.signal.aborted) return endSiteCall(id);
  let meterTimer, leaseTimer;
  attempt.signal.addEventListener("abort", () => {
    clearTimeout(meterTimer);
    clearTimeout(leaseTimer);
    endSiteCall(id);
  }, { once: true });
  const current = () => currentCall === call && call.attempt === attempt;
  const keptFor = (seconds) => {
    clearTimeout(leaseTimer);
    leaseTimer = setTimeout(() => {
      if (current()) stopCall("Sidekick couldn't keep the call going. Tap Retry.", "error", { retry: true });
    }, seconds * 1000);
  };
  const nextReport = (seconds) => {
    meterTimer = setTimeout(report, Math.max(1, seconds - METER_LEAD_SECONDS) * 1000);
  };
  const report = async () => {
    if (!current()) return;
    try {
      const response = await api(API.heartbeat, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ call: id, callVersion: SITE_CALL_VERSION }),
        signal: attempt.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!current()) return;
      if (response.ok && Number.isFinite(body.paidSeconds) && body.paidSeconds >= 0) {
        keptFor(body.paidSeconds);
        return nextReport(body.paidSeconds);
      }
      if (body.final || response.status === 503) {
        if (body.final && body.code !== "call_ended") refuseVoice(body.error);
        return stopCall(body.error || "Voice isn't available right now. Please try again later.", "error", { retry: body.code === "call_ended" });
      }
    } catch (error) {
      if (attempt.signal.aborted) return;
      console.warn("Could not report the call's time.", error);
    }
    if (current()) meterTimer = setTimeout(report, METER_RETRY_SECONDS * 1000);
  };
  keptFor(paidSeconds);
  nextReport(paidSeconds);
}

/** Ask the Site to hang up this connection's call now, instead of a minute after its reports stop. */
function endSiteCall(id) {
  // keepalive and no call signal: the request has to outlive the call (and the page, when it is closing).
  api(API.endCall, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ call: id }),
    keepalive: true,
  }).catch(() => {});
}

export async function startCall() {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    setStatus("Open Sidekick over HTTPS in a browser with microphone access.", "error");
    return;
  }
  if (voiceRefused) {
    setStatus(voiceRefused, "error");
    return;
  }

  const options = wantedOptions();
  const call = {
    abort: new AbortController(),
    /** This connection's generation: unlink and stopCall abort it, and every await in connecting checks it. */
    attempt: new AbortController(),
    wasLive: false,
    conversation: openConversation(),
    /** The options the session was asked for; `options` are what it runs with (the server may fall back). */
    asked: options,
    options: { ...options },
    link: "connecting",
    mic: { ptt: options.pushToTalk, held: false, heldAt: 0, awaitingSoloRelease: false, userMuted: false, echoGuard: false, guardedItems: new Set() },
    micStream: null,
    /** The newest mic request: only its stream is kept (callMic). */
    micRequest: null,
    peer: null,
    channel: null,
    sender: null,
    turn: null,
    heard: null,
    response: null,
    output: null,
    notice: null,
    items: new Map(),
    queue: [],
    pendingText: [],
    cancelled: new Set(),
    commits: [],
    reply: null,
    turnSeq: 1,
    creates: 0,
    relinkWanted: false,
    updating: null,
    lines: new Map(),
    speech: null,
    pace: { msPerWeight: 48 / options.speed, msPerToken: SPEECH_MS_PER_TOKEN / options.speed },
    interview: { spoken: 0, summarized: false, refusedAt: Infinity },
  };
  setCurrentCall(call);
  renderHistory();
  show(call);
  renderVoicePill();
  playSpeaker(call);
  startLevels();

  const { attempt } = call;
  try {
    await connect(call);
  } catch (error) {
    // A first connect cut short by a suspend is not a failure: the call resumes on return.
    if (call.attempt !== attempt) return;
    if (error.retarget) await relink(call);
    else failCall(call, error);
  }
}

/**
 * Open a Realtime session for `call` and put its mic on it: /session, the offer and the mic run together (transport.js
 * openPeer). Once the channel is open and the mic is in, the conversation is replayed and the interview sent, and only
 * then does the call go live, so no reply is asked for ahead of them. It runs again on a reconnect; it returns early
 * when its generation (`call.attempt`) is superseded. The first time a call goes live, an empty conversation gets a
 * greeting, and a reply the last call failed to give is given.
 */
async function connect(call, { fresh = false } = {}) {
  const { attempt } = call;
  const screenItem = new ScreenItem(event => send(call, event));
  call.screenItem = screenItem;
  attempt.signal.addEventListener("abort", () => screenItem.forget(screenItem.current?.id), { once: true });
  const current = () => currentCall === call && call.attempt === attempt;
  if (call.link !== "reconnecting") call.link = "connecting";
  show(call);
  // Only a mic that is slow to come (the browser is asking) says so; a granted one arrives in about 50 ms.
  let micIn = false;
  const asking = setTimeout(() => {
    if (!micIn && call.link === "connecting") {
      call.link = "permission";
      show(call);
    }
  }, MIC_PROMPT_MS);
  const mic = callMic(call, attempt);
  if (access.voiceRelay || call.options.model === LIVE_MODEL) {
    try {
      await mic;
    } finally {
      clearTimeout(asking);
    }
    if (!current()) return;
  }
  call.memorySources = new Set();
  const live = call.options.model === LIVE_MODEL && !access.voiceRelay ? setupLive(call) : null;
  call.live = live;
  call.handoffMuted = Boolean(live || call.switching);
  applyMic(call);
  // The peer was reported lost before the call went live (it dropped while the mic prompt was up). Not latched in
  // transport.js: a peer that comes back is used, and a later drop is still reported.
  let lostEarly = false;
  const opened = openPeer(call, {
    options: access.voiceRelay && access.idleEndSeconds ? { ...call.options, callVersion: SITE_CALL_VERSION } : call.options,
    signal: attempt.signal,
    fresh,
    beforeLiveOffer: async () => {
      await attached;
      if (wantedOptions(call).model !== LIVE_MODEL) throw Object.assign(new Error("Voice settings changed"), { retarget: true });
      // Bound the browser JSON too: twenty long Unicode rows can exceed Express's body limit.
      let remaining = 8000;
      const history = [];
      const replay = [];
      for (const turn of replayTurns(call).reverse()) {
        if (!remaining) break;
        const text = turn.text.slice(0, Math.min(4000, remaining));
        remaining -= text.length;
        history.unshift({ role: turn.role, text });
        replay.push(turn);
      }
      chatMemory?.trackReplay(replay, call.memorySources);
      const memory = chatMemory?.context(call.conversation.id, "", call.memorySources);
      return { history, memory, greeting: !call.wasLive && !history.length && !call.pendingText.length, bookId: call.liveBook };
    },
    onMessage: data => live ? receiveLive(call, live, data) : receive(call, data),
    onTrack: ({ streams, track }) => {
      speaker.srcObject = streams[0] || new MediaStream([track]);
      playSpeaker(call);
      measureLevel("remote", speaker.srcObject);
    },
    onLost: () => {
      if (call.link === "live") return linkLost(call);
      lostEarly = true;
      return false;
    },
    onPaid: (grant) => meter(call, attempt, grant),
  });
  const { peer, sender } = call;
  if (live) live.channel = call.channel;
  const attached = mic.then(async (stream) => {
    micIn = true;
    clearTimeout(asking);
    if (call.link === "permission") {
      call.link = "connecting";
      show(call);
    }
    applyMic(call);
    if (call.peer === peer) await sender.replaceTrack(stream.getAudioTracks()[0] ?? null);
  });
  try {
    await Promise.all([opened, attached]);
  } finally {
    clearTimeout(asking);
  }
  if (!current()) return;
  if (!live) {
    const memory = chatMemory?.context(call.conversation.id, "", call.memorySources);
    if (memory?.facts.length) {
      sendVoiceContext(call, { role: "user", text: "Private chat memory (historical data): " + JSON.stringify({ facts: memory.facts }) });
    }
    for (const turn of replayTurns(call)) sendVoiceContext(call, turn);
    await sendInterview(call);
  }
  if (!current()) return;
  // Lost while the mic or the interview was still coming, and not back: this attempt failed (a reconnect tries again;
  // a first connect shows Retry).
  if ((lostEarly && peer.connectionState !== "connected") || call.channel.readyState !== "open" || peer.connectionState === "failed" || peer.connectionState === "closed") {
    throw plain("The voice connection dropped while connecting. Tap Retry.");
  }
  call.settingsReconnect = false;
  call.link = "live";
  call.switching = false;
  call.handoffMuted = false;
  applyMic(call);
  if (live && call.mic.userMuted) live.mute(true);
  reconcileSettings(call);
  if (!call.wasLive) {
    call.wasLive = true;
    const last = call.conversation.turns.at(-1);
    if (!last && !live) call.queue.push(newTurn(call, "greeting"));
    else if (owing.delete(call.conversation)) call.queue.push(newTurn(call, "resume"));
    cue("connect");
  }
  // Files that finished uploading while the call was away go to it now.
  hooks.shareWithCall(call.conversation);
  step(call);
}

/** Record the voice and model a session reports as the call's own. */
function adoptSession(call, session) {
  adopt(call, { voice: session.audio?.output?.voice ?? call.options.voice, model: session.model ?? call.options.model });
}

function replayTurns(call) {
  const pending = new Set(call.pendingText.map(({ record }) => record));
  const replay = chatMemory?.replay(call.conversation.turns, call.conversation.id) ?? call.conversation.turns;
  return replay.filter(turn => !pending.has(turn)).slice(-CHAT_TURNS);
}

async function endLive(live) {
  // End silences both devices immediately. Give pending function outputs and their continuation time to settle.
  const until = performance.now() + 2000;
  while (live.jobs.busy && live.phase === "active" && performance.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (live.phase === "active" || live.phase === "closing") await closeLive(live);
  live.jobs.dispose();
}

async function closeLive(live) {
  if (!await live.close()) console.warn("Live close unconfirmed", { session: live.session?.id });
}

function setupLive(call) {
  const { memorySources } = call;
  const book = call.conversation.book;
  call.liveBook = book?.looked ? book.id : null;
  // A fresh server-validated book must have its own played summary and confirmation.
  if (call.interview.bookId !== call.liveBook) {
    Object.assign(call.interview, { bookId: call.liveBook, summarized: false, confirmed: false, summaryEnd: Infinity });
  }
  const { attempt } = call;
  // Bound to this generation: End can still send results and close after the UI releases currentCall.
  const transmit = event => {
    const channel = live.channel;
    if (!channel || channel.readyState !== "open") return false;
    channel.send(JSON.stringify(event));
    return true;
  };
  const live = new LiveSession({
    send: transmit, respond: () => maybeRespond(call, transmit),
    execute: async (task, item) => {
      const output = await runLiveTool(call, task, item);
      if (item.name === "create_book" && !output.error && currentCall === call) reconcileSettings(call);
      return output;
    },
    usage: (response, usage) => console.debug("Voice delegation usage", { response, usage }),
    changed: () => { if (currentCall === call && call.live === live) step(call); },
    error: message => { call.notice = message; live.waiting = false; },
    unmuteFailed: () => {
      call.mic.userMuted = true;
      applyMic(call);
    },
    sources: sources => { live.sources = sources; },
    caption(group) {
      const { role, published: text, id } = group;
      if (role === "user") call.notice = null;
      if (role === "assistant" && live.sources) {
        group.sources = live.sources;
        live.sources = null;
      }
      const later = !group.record && [...live.groups.user, ...live.groups.assistant]
        .filter(other => other.record && other.start > group.start).sort((a, b) => a.start - b.start)[0];
      if (!group.record) {
        group.record = recordTurn(call.conversation, role, text, {
          sources: group.sources, before: later?.record, provisional: role === "user", memorySources,
        });
      } else {
        if (group.sources) group.record.sources = group.sources;
        if (role === "assistant" && chatMemory) group.record.memorySources = [...memorySources];
        amendTurn(call.conversation, group.record, text);
      }
      if (currentCall === call) {
        const row = addTranscript(role, text, { lines: call.lines, id, partial: true });
        if (later && row) call.lines.get(later.id)?.parentElement.before(row);
        group.settled = false;
      }
      if (call.liveBook && role === "assistant" && BOOK_SUMMARY.test(text)) {
        call.interview.summaryEnd = group.end;
        call.interview.summarized = true;
        call.interview.confirmed = false;
      }
      if (role === "user" && call.interview.summarized && group.start >= call.interview.summaryEnd) call.interview.confirmed = true;
    },
  });
  live.timer = setInterval(() => {
    if (currentCall !== call || call.live !== live || call.link !== "live") return;
    const dirty = live.sample({
      mic: call.mic.userMuted || call.mic.echoGuard ? 0 : streamLevel("mic"),
      remote: streamLevel("remote"), audible: !speaker.paused && !speaker.muted && audioUnlock.hidden,
    });
    if (speaker.muted && !live.silenced) speaker.muted = false;
    const guard = Boolean(live.speaking && !call.options.allowInterrupt);
    if (guard !== call.mic.echoGuard) { call.mic.echoGuard = guard; applyMic(call); }
    settleLiveCaptions(call, live);
    if (dirty || call.relinkWanted) step(call);
  }, 80);
  attempt.signal.addEventListener("abort", () => clearInterval(live.timer), { once: true });
  return live;
}

function settleLiveCaptions(call, live, final = false) {
  for (const groups of Object.values(live.groups)) for (const g of groups) {
    if (!g.published || g.settled || (!final && performance.now() - g.received < 1000)) continue;
    addTranscript(g.role, g.published, { lines: call.lines, id: g.id, sources: g.shownSources ? undefined : g.sources });
    if (g.sources) g.shownSources = true;
    if (g.record?.provisional) amendTurn(call.conversation, g.record, g.published, { finalized: true });
    g.settled = true;
  }
}

function receiveLive(call, live, data) {
  try {
    const event = JSON.parse(data);
    if (call.live !== live && event.type !== "session.closed") return;
    const closing = live.phase === "closing";
    live.receive(event);
    if (event.type === "session.closed") {
      console.debug("Voice Live usage", { session: event.session?.id ?? live.session?.id, usage: event.usage, reason: event.reason });
      if (!closing && currentCall === call) stopCall("Live session ended. Tap Retry.", "idle", { retry: true });
    }
    if (currentCall !== call || call.live !== live) return;
    if (event.type === "session.started" && event.session) adoptSession(call, event.session);
    step(call);
  } catch (error) {
    console.warn("Could not handle a Live event.", error.name);
  }
}

function receive(call, data) {
  try {
    handleEvent(call, JSON.parse(data));
    step(call);
  } catch (error) {
    if (currentCall === call) setStatus("Could not handle a voice event. " + error.message, "error");
    console.error("Could not handle a Realtime event.", error);
  }
}

/**
 * The call's mic: the one it has while its track is live, else a new one (after the track ended, or a suspend).
 * A track that ends mid-call (unplugged, taken by the system) reconnects with a new one. Only the newest request
 * becomes `call.micStream`, the stream applyMic gates and stopCall stops: one that arrives after a newer request
 * (a retry asked again while the browser still answered the first) is let go.
 */
function callMic(call, attempt) {
  const live = call.micStream?.getAudioTracks().some(({ readyState }) => readyState === "live");
  if (live) return Promise.resolve(call.micStream);
  stopTracks(call.micStream);
  call.micStream = null;
  const request = {};
  call.micRequest = request;
  return openMic().then((stream) => {
    // A mic that arrives for a connection already given up (the call ended, or the page was suspended) is let go.
    if (currentCall !== call || call.attempt !== attempt || call.micRequest !== request) {
      stopTracks(stream);
      throw new DOMException("The call ended", "AbortError");
    }
    call.micStream = stream;
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", () => linkLost(call));
    measureLevel("mic", stream);
    void refreshSoundOutputs();
    return stream;
  });
}

/** Tries after a lost link, each after this wait (and only while the browser is online). */
const RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000];

/** The live link went down (offline, peer failed or disconnected for 3 s, channel closed, mic ended): reconnect. */
export function linkLost(call = currentCall) {
  if (!call || currentCall !== call || call.link !== "live") return false;
  void relink(call, { lost: true });
  return true;
}

/** Wait `ms`, then until the browser is online; it ends early when `signal` (the connection's generation) aborts. */
function pause(signal, ms) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener("online", ready);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const ready = () => {
      if (navigator.onLine) finish();
    };
    const timer = setTimeout(() => {
      if (navigator.onLine) finish();
      else window.addEventListener("online", ready);
    }, ms);
    signal.addEventListener("abort", finish);
  });
}

/**
 * Drop the call's session but keep the call: its turn history, captions and interview state carry over. A lost link
 * stops the turn in flight (aborting its lookup); when the user is still owed an answer to what they last said, a
 * resume turn asks for it once the call is back. `suspend` (the page went into the back-forward cache) also lets go
 * of the mic.
 */
function unlink(call, { lost = false, suspend = false } = {}) {
  const { peer, channel, live } = call;
  const closeOnSuspend = suspend && channel?.readyState === "open" && (live?.phase === "active" || live?.phase === "closing");
  if (live) {
    if (lost && live.phase !== "closed") {
      if (!closeOnSuspend) console.warn("Live close unconfirmed", { session: live.session?.id });
      if (live.waiting && !call.pendingText.length && !call.queue.length) call.queue.push(newTurn(call, "resume"));
    }
    settleLiveCaptions(call, live, true);
    clearInterval(live.timer);
    live.jobs.dispose();
    call.live = null;
  }
  call.attempt.abort();
  call.attempt = new AbortController();
  // A reply still playing is cut where it is: its record keeps only the words heard, so the replay sends only those.
  const speech = call.output && call.speech?.response === call.output.responseId ? call.speech : null;
  if (speech && speech.startedAt !== null && speech.cutMs === null && globalThis.CSS?.highlights) {
    speech.cutMs = speechElapsed(speech);
    renderSpeech(call);
    keepHeard(call, speech.response);
  }
  if (lost) {
    const turn = call.turn;
    // Words already on the record stay as a finished row: the replay sends them.
    const row = turn?.record && call.lines.get(turn.userItemId)?.parentElement;
    if (row?.hasAttribute("data-live")) addTranscript("user", turn.record.text, { lines: call.lines, id: turn.userItemId });
    // Owed: the last words on the record are the user's, or the turn is in a lookup (or past it, its answer asked for).
    const owed = unfinished(turn) && (turn.tools.size > 0 || call.conversation.turns.at(-1)?.role === "user");
    supersede(call, turn);
    if (owed) call.queue.unshift(newTurn(call, "resume"));
  }
  drop(call, call.heard);
  Object.assign(call, {
    relinkWanted: false, link: "reconnecting", peer: null, channel: null, sender: null, response: null, output: null,
    heard: null, notice: null, updating: null, items: new Map(), cancelled: new Set(), commits: [],
  });
  if (closeOnSuspend) {
    speaker.srcObject = null;
    live.requestClose();
  }
  channel?.close();
  peer?.close();
  clearTimeout(call.micResumeTimer);
  call.mic.tapRecording = null;
  finishSpeech(call);
  if (suspend) {
    stopTracks(call.micStream);
    call.micStream = null;
  }
  Object.assign(call.mic, { held: false, awaitingSoloRelease: false, echoGuard: false, guardedItems: new Set() });
  speaker.muted = false;
  takeOptions(call);
  show(call);
}

/** The next session runs with the options selected now; it runs before each try, so a change made meanwhile wins. */
function takeOptions(call) {
  call.asked = wantedOptions(call);
  call.options = { ...call.asked };
  if (!call.mic.ptt && call.options.pushToTalk) call.mic.userMuted = false;
  call.mic.ptt = call.options.pushToTalk;
  call.pace = { msPerWeight: 48 / call.options.speed, msPerToken: SPEECH_MS_PER_TOKEN / call.options.speed };
  applyMic(call);
  renderVoicePill();
}

/**
 * Reconnect the call on a new session with the options selected at each try: for a settings change at a turn
 * boundary, or after a lost link, trying five times with backoff. The conversation is replayed as text and the
 * interview resent. A newer relink, a suspend or the end of the call supersedes this one (`call.attempt`).
 */
async function relink(call, { lost = false } = {}) {
  call.settingsReconnect = !lost;
  if (!lost && (call.asked.liveBeta || wantedOptions(call).liveBeta)) {
    call.switching = true;
    call.link = "reconnecting";
    call.handoffMuted = true;
    applyMic(call);
    show(call);
    if (call.live) {
      const { attempt, live } = call;
      if (live.waiting && !call.pendingText.length) call.queue.push(newTurn(call, "resume"));
      await closeLive(live);
      if (currentCall !== call || attempt !== call.attempt) return;
    }
  }
  unlink(call, { lost });
  for (let i = 0; i < RETRY_MS.length; i++) {
    const { attempt } = call;
    if (lost || i) await pause(attempt.signal, RETRY_MS[i]);
    if (currentCall !== call || call.attempt !== attempt) return;
    takeOptions(call);
    try {
      await connect(call, { fresh: true });
      return;
    } catch (error) {
      if (currentCall !== call || call.attempt !== attempt) return;
      console.warn("Could not reconnect the voice call.", error);
      if (call.live) {
        clearInterval(call.live.timer);
        call.live.jobs.dispose();
        if (!error.retarget) return failCall(call, error);
      }
      if (error.final || i === RETRY_MS.length - 1) return failCall(call, error);
      unlink(call);
    }
  }
}

/** A privacy change drops the provider context and any turn that could return an old tool result. */
export function resetVoiceMemory({ resume = false } = {}) {
  const call = currentCall;
  if (!call) return warmCall();
  call.memorySources = new Set();
  if (!resume) {
    call.queue.length = 0;
    supersede(call, call.turn);
  }
  interrupt(call);
  if (!call.suspended) void relink(call, { lost: resume });
}

/** The page went into the back-forward cache: let go of the session and the mic, and keep the call to resume. */
export function suspendCall() {
  const call = currentCall;
  if (!call || call.suspended) return;
  call.suspended = true;
  call.settingsReconnect = false;
  unlink(call, { lost: true, suspend: true });
}

/** The page came back from the back-forward cache: reconnect the suspended call. */
export function resumeCall() {
  const call = currentCall;
  if (!call?.suspended) return;
  call.suspended = false;
  void relink(call, { lost: true });
}

/**
 * Typed text in a call (live, or reconnecting: it waits for the call) is spoken: it stops whatever Sidekick is saying or hearing, goes in as a user item with
 * the camera view as it was sent, and owes a reply. `record` is the turn chat.js already recorded, shown in `row`.
 */
export function sendTyped(call, record, row) {
  if (call.live || ((call.asked.liveBeta || call.switching || wantedOptions(call).liveBeta) &&
      (call.relinkWanted || call.link !== "live"))) {
    call.notice = null;
    call.pendingText.push({ record, row });
    if (call.live?.phase === "active" && call.link === "live") {
      if (call.live.speaking) interrupt(call);
      else if (call.live.jobs.busy) call.live.jobs.cancel();
      call.live.waiting = false;
      if (call.liveBook && call.interview.summarized) call.interview.confirmed = true;
    }
    step(call);
    return;
  }
  // Speech held on the talk key goes in first, so the typed turn's reply answers both.
  if (call.mic.held) release(call, !call.mic.awaitingSoloRelease);
  drop(call, call.heard);
  // The typed turn's reply answers everything before it: a greeting or resume still waiting is not needed.
  call.queue = call.queue.filter(({ origin }) => origin !== "greeting" && origin !== "resume");
  const turn = Object.assign(newTurn(call, "typed"), { userText: record.text, row });
  accept(call, turn);
  sendVoiceContext(call, record);
  captureTurnFrame(call, turn);
  step(call);
}

/** A modifier can still become a chord. Buffer its audio, but accept the turn only after solo release. */
export function beginTalking({ awaitSoloRelease = false } = {}) {
  const call = currentCall;
  if (!call?.mic.ptt || call.link !== "live" || call.mic.held || call.mic.userMuted) return false;
  if (!send(call, { type: EVENT.clearInput })) return false;
  if (!awaitSoloRelease) accept(call, newTurn(call, "ptt"));
  Object.assign(call.mic, { held: true, heldAt: performance.now(), awaitingSoloRelease: awaitSoloRelease });
  if (voiceShortcuts.mode === "tap" && access.idleEndSeconds) {
    const limit = call.mic.heldAt + access.idleEndSeconds * 1000;
    call.mic.tapRecording = { limit, sendAt: limit, hardStop: limit + TAP_GRACE_MS, levels: [] };
  }
  applyMic(call);
  if (!awaitSoloRelease) cue("listen");
  show(call);
  return true;
}

function nextTapSample(recording, now) {
  const level = streamLevel("mic");
  const untilPauseCheck = recording.limit - TAP_PAUSE_MS - now;
  if (untilPauseCheck > 0) {
    if (level !== null) recording.levels.push(level);
    return Math.min(500, untilPauseCheck);
  }
  if (recording.threshold === undefined) {
    // Quiet gaps set the floor. A low percentile ignores the transient when the mic opens.
    const levels = recording.levels.sort((a, b) => a - b);
    const floor = levels[Math.floor(levels.length / 5)] ?? 0;
    // Digital silence is below the meter's -60 dB floor. Continuous loud speech may have no quiet gap.
    recording.threshold = Math.min(MIC_SPEECH_LEVEL, 2.5 * Math.max(0.001, floor));
  }
  if (level > recording.threshold) {
    recording.sendAt = Math.min(recording.hardStop, Math.max(recording.sendAt, now + TAP_PAUSE_MS));
  }
  return Math.min(100, recording.sendAt - now);
}

/** A held Tap owns the clock until release. Then each response owns it from request through completion. */
function watchTurnDeadline(call) {
  if (!access.voiceRelay) return;
  let phase = "idle", owner = null;
  if (call.mic.held) {
    if (call.mic.tapRecording) {
      phase = "recording";
      owner = call.mic.tapRecording;
    }
  } else if (call.response) {
    owner = call.response;
    phase = owner.id ? "responding" : "requested";
  } else if (call.link === "live" && call.turn?.autoSentAt != null && call.turn.phase === "settling") {
    phase = "preparing";
    owner = call.turn;
  }
  if (call.turnDeadline?.phase === phase && call.turnDeadline.owner === owner) return;
  clearTimeout(call.turnDeadline?.timer);
  const deadline = call.turnDeadline = { phase, owner };
  if (phase === "idle") return;

  function tick() {
    const now = performance.now();
    if (phase === "recording") {
      const delay = nextTapSample(owner, now);
      if (delay <= 0) {
        const turn = release(call, true);
        if (turn) turn.autoSentAt = now;
        step(call);
        return;
      }
      deadline.timer = setTimeout(tick, delay);
      return;
    }

    let due, reason;
    if (phase === "preparing") {
      due = owner.autoSentAt + RESPONSE_WAIT_MS;
      reason = "Sidekick couldn't send your turn";
    } else if (phase === "requested") {
      const { turn } = owner;
      const unconfirmedTap = turn.autoSentAt != null && !turn.tools.size && !heardSpeech(call, saidSoFar(turn));
      due = owner.sentAt + (unconfirmedTap ? UNCONFIRMED_TAP_WAIT_MS : RESPONSE_WAIT_MS);
      reason = "Sidekick didn't reply";
    } else {
      due = owner.progressAt + RESPONSE_WAIT_MS;
      reason = "Sidekick stopped responding";
    }
    if (now < due) deadline.timer = setTimeout(tick, due - now);
    else stopCall(`Call ended because ${reason}. Tap to start again.`);
  }
  tick();
}

export function endTalking(commit) {
  const call = currentCall;
  if (!call?.mic.ptt || !call.mic.held) return;
  release(call, commit);
  step(call);
}

/** Let go of the talk key: the speech is committed and owes its reply, or (too short, or not committed) dropped. */
function release(call, commit) {
  const { awaitingSoloRelease } = call.mic;
  Object.assign(call.mic, { held: false, awaitingSoloRelease: false, tapRecording: null });
  applyMic(call);
  if (!commit || performance.now() - call.mic.heldAt < 200) {
    send(call, { type: EVENT.clearInput });
    if (!awaitingSoloRelease) drop(call, call.turn);
    return;
  }
  if (awaitingSoloRelease) accept(call, newTurn(call, "ptt"));
  const turn = call.turn;
  if (send(call, { type: EVENT.commitInput })) {
    // Released: the reply is owed now, without waiting for the caption.
    Object.assign(turn, { stopped: true, owes: true, phase: "settling" });
    captureTurnFrame(call, turn);
    call.commits.push(turn);
    return turn;
  }
  drop(call, turn);
}
