import { createVideoPip } from "./video-pip.js";
import { canPinSidekick, createOrbPip, mountOrbView } from "./orb-pip.js";
import { ariaKey, bindVoiceKeys, keyLabel } from "./shortcuts.js";
import { camera, captureStatus, stopCapture, visualChanges } from "../camera.js";
import { demo } from "../shared.js";
import { micStatus } from "./microphone.js";
import { attachTalkMode, cuesEnabled, voiceShortcuts } from "../settings.js";
import { renderCallView, renderLastImage } from "../ui.js";
import { audioUnlock, currentCall, playSpeaker } from "./transport.js";

const status = document.querySelector("#status");
const cameraScreen = document.querySelector("#camera-screen");
const callButton = document.querySelector("#call");
const stopVoiceButton = document.querySelector("#stop-voice");
const voiceOrb = document.querySelector("#voice-orb");
const retryButton = document.querySelector("#retry-call");

/** Call actions app.js registers at boot, so the controls never import the call. */
const isSafari = /Version\/.*Safari\//.test(navigator.userAgent);
const hooks = {};
export function connectStage(actions) {
  Object.assign(hooks, actions);
  attachVoiceKeys(window);
  for (const type of ["status", "sourcechange"]) visualChanges.addEventListener(type, () => {
    renderCapture();
    renderVisual(currentCall);
  });
  let picker;
  visualChanges.addEventListener("screenpicker", ({ detail: share }) => {
    picker = { call: currentCall, share };
    // Safari keeps activation for its window picker if PiP starts on an already playing video.
    if (currentCall && videoPip?.ready && !videoPip.active() && isSafari) {
      openFloatCard(currentCall);
    }
  });
  visualChanges.addEventListener("screengranted", ({ detail: share }) => {
    const request = picker;
    picker = null;
    if (request?.share === share) pinSharedScreen(request.call, share);
  });
}

export function pinSharedScreen(call, share) {
  if (!canPin || !call || share?.source !== "screen") return;
  const currentShare = () => call === currentCall && share === camera && share.track?.readyState === "live";
  void pinned.open({ currentShare }).then(() => render(currentCall), error => console.warn("Automatic pin unavailable.", error));
}

const pinButton = document.querySelector("#pin-sidekick");
const canPin = canPinSidekick(window);
const floatButton = document.querySelector("#float-status");
const floatRetry = document.querySelector("#retry-float");
let refusedFloatCall;
const videoPip = window.documentPictureInPicture ? null : createVideoPip(() => {
  const state = voiceState(currentCall);
  return { state, stateLabel: state === "speaking" ? "Speaking" : state === "listening" && micStatus(currentCall) === "open" ? "Listening" : LABELS[state] || "Ready",
    mic: document.querySelector("#mic-status").textContent, source: document.querySelector("#capture-source").textContent,
    snapshot: currentCall?.questionVisual };
}, updateFloatButtons);
let videoCall;

function updateFloatButtons() {
  const available = videoPip && currentCall && !videoPip.active();
  if (!available) refusedFloatCall = null;
  const retry = available && refusedFloatCall === currentCall;
  floatRetry.hidden = !retry;
  floatButton.hidden = !available || Boolean(retry);
}

async function openFloatCard(call, manual = false) {
  try {
    await videoPip.open();
  } catch {
    if (call !== currentCall) return;
    refusedFloatCall = call;
    if (manual) setStatus("Couldn't float the status card. Try Float status again.", "error");
  }
  updateFloatButtons();
}

for (const button of [floatButton, floatRetry]) {
  button.addEventListener("click", () => openFloatCard(currentCall, true));
}
let talkWindow = null;
const pinned = createOrbPip(window.documentPictureInPicture, (win, signal) => {
  const view = mountOrbView(win, signal, {
    attachVoiceKeys, attachOrb, attachTalkMode, attachComposer: hooks.attachPinnedComposer,
    toggleMute: () => hooks.setMuted(!currentCall.mic.userMuted),
    interrupt: () => hooks.stopSidekick(), end: () => hooks.stopCall(), stopScreen: stopCapture,
  });
  moveMeter(win);
  signal.addEventListener("abort", () => {
    moveMeter(window);
    if (talkWindow === win) {
      talkWindow = null;
      hooks.endTalking(false);
    }
  }, { once: true });
  return view;
});

pinButton.addEventListener("click", async () => {
  try {
    await pinned.open();
    render(currentCall);
  } catch (error) {
    console.warn("Could not pin Sidekick.", error);
    setStatus("Couldn't pin Sidekick. Try Pin Sidekick again.", "error");
  }
});

export function closePinnedOrb() {
  pinned.close();
  videoPip?.close();
  videoCall = null;
}

const LABELS = {
  permission: "Allow the microphone…", connecting: "Connecting…", reconnecting: "Reconnecting…", hearing: "Listening…",
  thinking: "Thinking…", searching: "Checking the web…", speaking: "Sidekick is speaking…", muted: "Muted",
};
/** The states in which a tap on the orb stops Sidekick (hands-free). */
const STOPPABLE = new Set(["thinking", "searching", "speaking"]);
function canStop(call) {
  return STOPPABLE.has(voiceState(call)) || Boolean(call?.response && !call.response.cancelled);
}
const keyboardHint = matchMedia("(pointer: fine) and (hover: hover) and (min-width: 600px)");
/** A lookup this long with nothing playing gets a soft earcon, so silence does not read as a dropped call. */
const SEARCH_CUE_MS = 2_500;
let searchCue = null;
/** The message shown when no call is live: why the last one ended, or nothing; `retry` offers Retry beside it. */
let notice = { message: "", state: "idle", retry: false };

/** What the call is doing, for the screen. First match wins; searching and speaking overlap, and speaking shows. */
export function voiceState(call) {
  if (!call) return "idle";
  if (call.link !== "live") return call.link;
  const { turn, mic } = call;
  if (call.live?.state) return call.live.state;
  if (call.output?.playing && !call.output.cleared) return "speaking";
  if (call.heard || mic.held) return "hearing";
  if (turn?.phase === "searching") return "searching";
  if (turn?.phase === "settling" || turn?.phase === "thinking") return "thinking";
  if (mic.userMuted) return "muted";
  return "listening";
}

function setLabel(button, label) {
  button.setAttribute("aria-label", label);
  button.title = label;
}

const MIC_LABELS = { switching: "Mic closed · switching mode", open: "Mic open", hearing: "Mic open · hearing you",
    muted: "Mic muted", paused: "Mic paused", "hold-to-talk": "Mic closed" };
const VISUAL_LABELS = { pending: "Preparing snapshot…", sent: "Snapshot sent with your question", reused: "Screen unchanged",
    screenshot: "Attached screenshot sent with your question", unavailable: "No picture for this question" };

function renderMic(call) {
  let stateOfMic = call && micStatus(call);
  if (stateOfMic === "open" && call.mic.held && meter?.hearing) stateOfMic = "hearing";
  for (const indicator of [document.querySelector("#mic-status"), pinned.view?.mic]) {
    if (!indicator) continue;
    indicator.hidden = false;
    indicator.dataset.state = stateOfMic || "";
    let text = MIC_LABELS[stateOfMic] || "Mic off";
    if (stateOfMic === "paused" && call.mic.echoGuard) {
      text = voiceState(call) === "speaking" ? "Mic paused while Sidekick speaks" : "Mic reopening after reply";
    }
    if (indicator.textContent !== text) indicator.textContent = text;
  }
}

function renderCapture() {
  const { name, reason } = captureStatus();
  const label = name ? "Sidekick is looking at: " + name : (reason ? "Sidekick can't see anything · " + reason : "No source selected");
  document.querySelector(".source-row").hidden = !demo && !name && !reason && !camera?.source;
  const preview = document.querySelector("#show-preview");
  preview.hidden = !demo && !camera?.source;
  if (preview.hidden) {
    preview.setAttribute("aria-expanded", "false");
    document.querySelector("#preview-pop").hidden = true;
  }
  const sourceName = document.querySelector("#source-name");
  const summary = name && camera?.source !== "screen" ? "Camera · " + name : name || reason || (demo ? "Sample camera preview" : "Starting capture…");
  if (sourceName.textContent !== summary) sourceName.textContent = summary;
  sourceName.title = summary;
  sourceName.dataset.ready = String(Boolean(name));
  const source = document.querySelector("#capture-source");
  if (source.textContent !== label) source.textContent = label;
  document.querySelector("#capture-hint").hidden = !name;
  const stop = document.querySelector("#stop-capture");
  stop.hidden = !camera?.source;
  stop.textContent = camera?.failed ? "Dismiss" : camera?.opening ? "Cancel" : camera?.source === "screen" ? "Stop sharing" : "Turn off camera";
  if (camera?.source && camera.source !== "screen") {
    const chip = document.querySelector("#screen-chip");
    chip.hidden = false;
    document.querySelector("#screen-status").textContent = name || reason || "Camera";
  }
  const routeStop = document.querySelector("#stop-screen");
  routeStop.textContent = stop.textContent;
  routeStop.setAttribute("aria-label", camera?.source === "screen" ? "Stop sharing your screen" : stop.textContent);
  videoPip?.draw();
  const sharing = pinned.view?.sharing;
  if (sharing) {
    const text = sharing.querySelector("span");
    if (text.textContent !== label) text.textContent = label;
    sharing.querySelector("button").hidden = stop.hidden;
    sharing.querySelector("button").textContent = stop.textContent;
  }
}

function renderVisual(call) {
  const visual = call?.questionVisual;
  renderLastImage();
  const waiting = Boolean(call && !visual && captureStatus().name);
  for (const panel of [document.querySelector("#question-visual"), pinned.view?.visual]) {
    if (!panel) continue;
    panel.hidden = !visual && !waiting;
    const thumb = panel.querySelector("img");
    if (visual?.image && thumb.getAttribute("src") !== visual.image) thumb.src = visual.image;
    if (!visual?.image) thumb.removeAttribute("src");
    thumb.hidden = !visual?.image;
    const caption = panel.querySelector("span");
    const label = VISUAL_LABELS[visual?.kind] || (waiting ? "Waiting for a question" : "");
    if (caption.textContent !== label) caption.textContent = label;
  }
}

/**
 * The only writer of the voice state, the status line and the call controls. #call starts a call, then is Mute
 * (hands-free) or the talk control (push to talk); End ends it; the orb's label names what a tap on it does.
 */
export function render(call) {
  const state = voiceState(call);
  holdScreen(call);
  const idle = state === "idle" || state === "ended";
  const ptt = Boolean(call?.mic.ptt);
  const tap = voiceShortcuts.mode === "tap";
  const verb = tap ? "Tap" : "Hold";
  const purpose = tap && call?.mic.held ? "to send" : "to talk";
  const gesture = verb + " " + purpose;

  const showHint = ptt && (state === "listening" || (state === "hearing" && tap && call.mic.held));
  let label = LABELS[state];
  if (state === "listening") label = call.mic.echoGuard ? "Reply finished" : micStatus(call) === "open" ? "Listening" : "Ready";
  if (state === "hearing" && ptt) label = "Recording…";
  if (showHint && keyboardHint.matches && !navigator.maxTouchPoints) label = verb + " " + keyLabel(voiceShortcuts.talk) + " " + purpose;
  const switching = call?.switching || (call?.relinkWanted && call.hybridChange);
  const switchLabel = call?.live && call.link === "live" && !call.live.measured && !call.mic.userMuted
    ? "Mute to switch voice models." : "Switching…";
  const message = idle ? notice.message : call.notice ?? (switching ? switchLabel : label);
  pinButton.hidden = !canPin || !call || (call.link !== "live" && call.link !== "reconnecting");
  if (!call) closePinnedOrb();
  cameraScreen.dataset.voiceState = state;
  if (state !== "searching") {
    clearTimeout(searchCue);
    searchCue = null;
  } else if (!searchCue) {
    searchCue = setTimeout(() => {
      if (voiceState(currentCall) === "searching") cue("wait");
    }, SEARCH_CUE_MS);
  }
  renderCallView();
  // #status is a live region, so it is only written when its text changes.
  if (status.textContent !== message) status.textContent = message;
  status.dataset.state = idle ? notice.state : call.notice ? "error" : /^(permission|connecting|reconnecting)$/.test(state) ? "connecting" : "live";
  status.dataset.speaking = String(state === "speaking");
  retryButton.hidden = !(idle && notice.retry);

  renderMic(call);
  document.querySelector("#mic-settings").hidden = !call?.mic.echoGuard;
  renderCapture();
  renderVisual(call);
  if (videoPip && call && call !== videoCall) {
    videoCall = call;
    try {
      videoPip.prepare();
      if (isSafari && camera?.source === "screen" && camera.track?.readyState === "live") {
        openFloatCard(call);
      }
    } catch (error) { console.warn("Could not prepare floating status.", error); }
  }
  updateFloatButtons();
  const muted = Boolean(call?.mic.userMuted);
  callButton.dataset.hold = String(ptt);
  callButton.classList.toggle("live", Boolean(call) && !muted);
  callButton.classList.toggle("muted", muted);
  callButton.classList.toggle("recording", Boolean(call?.mic.held));
  if (call && !ptt) callButton.setAttribute("aria-pressed", String(muted));
  else callButton.removeAttribute("aria-pressed");
  if (call && !(ptt && muted)) callButton.setAttribute("aria-keyshortcuts", ariaKey(ptt ? voiceShortcuts.talk : voiceShortcuts.mute));
  else callButton.removeAttribute("aria-keyshortcuts");
  setLabel(callButton, !call ? "Start voice" : muted ? "Unmute microphone" : ptt ? gesture : "Mute microphone");
  const talkLabel = document.querySelector("#talk-label");
  talkLabel.textContent = !call ? "Call Sidekick" : muted ? "Unmute" : ptt ? (tap && call.mic.held ? "Send" : verb) : "Mute";
  const stoppable = Boolean(call && canStop(call));
  document.querySelector("#stop-reply").hidden = !stoppable;
  if (pinned.view?.interrupt) pinned.view.interrupt.hidden = !stoppable;
  stopVoiceButton.hidden = !call;
  const orbTalk = ptt && !call.mic.switching;
  const view = pinned.view;
  if (view) {
    view.root.dataset.voiceState = state;
    view.hint.hidden = !orbTalk || camera?.source !== "screen" || !camera.track;
    view.hint.textContent = (tap ? "Tap" : "Hold") + " the orb to talk.";
    const callLabel = call.notice || switching ? message : state === "speaking" ? "Speaking" : showHint ? "Ready" : message;
    if (view.status.textContent !== callLabel) view.status.textContent = callLabel;
    view.mute.textContent = muted ? "Unmute" : "Mute";
    setLabel(view.mute, muted ? "Unmute microphone" : "Mute microphone");
  }
  const toggleMic = call?.link === "live" && !call.mic.switching && !ptt;
  const micAction = muted ? "Unmute microphone" : "Mute microphone";
  const talkAction = muted ? micAction : gesture;
  const action = !call ? "Start voice" : orbTalk ? talkAction : stoppable ? "Stop Sidekick" : toggleMic ? micAction : null;
  const orbLabel = document.querySelector("#orb-label");
  let orbText = "";
  if (!call) orbText = "Call Sidekick";
  else if (orbTalk) orbText = muted ? "Unmute" : gesture;
  else if (toggleMic && !stoppable) orbText = muted ? "Unmute mic" : "Mute mic";
  if (orbLabel.textContent !== orbText) orbLabel.textContent = orbText;
  for (const orb of [voiceOrb, view?.orb]) {
    if (!orb) continue;
    if (orbTalk && !muted) orb.setAttribute("aria-keyshortcuts", ariaKey(voiceShortcuts.talk));
    else orb.removeAttribute("aria-keyshortcuts");
    setLabel(orb, action ?? label);
    if (action) orb.removeAttribute("aria-disabled");
    else orb.setAttribute("aria-disabled", "true");
  }
}

/** The screen wake lock: held while a call is up (reconnecting included), so a phone screen does not sleep mid-call. */
let screenLock = null;

/**
 * Hold or let go of the screen wake lock for `call`. render() calls it after every transition. A refused request is
 * not retried until the page is shown again (retakeScreen).
 */
function holdScreen(call) {
  if (!navigator.wakeLock) return;
  if (!call || call.link === "ended") {
    screenLock?.sentinel?.release().catch(() => {});
    screenLock = null;
    return;
  }
  if (screenLock || document.visibilityState !== "visible") return;
  const lock = { sentinel: null };
  screenLock = lock;
  navigator.wakeLock.request("screen").then((sentinel) => {
    if (screenLock !== lock) return void sentinel.release().catch(() => {});
    lock.sentinel = sentinel;
    sentinel.addEventListener("release", () => {
      if (screenLock === lock) screenLock = null;
    });
  }, (error) => {
    lock.refused = true;
    console.warn("Could not keep the screen on.", error);
  });
}

/** The page is shown again: the browser let go of the lock while it was hidden, so take it again (once if refused). */
export function retakeScreen() {
  if (screenLock?.refused) screenLock = null;
  holdScreen(currentCall);
}

/** Show a message: during a call it is an error notice until the next turn; otherwise it stays until the next call. */
export function setStatus(message, state = "live", { retry = false } = {}) {
  if (currentCall) currentCall.notice = message;
  else notice = { message, state, retry };
  render(currentCall);
}

/** The orb's loudness meter: one AnalyserNode per stream (the mic and Sidekick's voice), read each frame. */
let meter = null;

function rms(analyser, samples) {
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / samples.length);
}

/** Measured speaker-stream level when the peer does not supply inbound audio stats. */
export function remoteLevel() {
  const analyser = meter?.analysers.get("remote");
  if (analyser && meter.context.state === "running") return rms(analyser, meter.samples);
}

/** Start the meter in the start tap, so the AudioContext is allowed to run. The orb is decoration: a failure only stills it. */
export function startLevels() {
  stopLevels();
  let context;
  try {
    context = new AudioContext();
    void context.resume();
  } catch (error) {
    console.warn("Could not start the voice level meter.", error);
    return;
  }
  meter = { context, analysers: new Map(), samples: new Float32Array(1024), level: 0, shown: 0, micAt: -Infinity, hearing: false, frame: 0, win: window };
  meter.tick = () => {
    const now = performance.now();
    let loudest = 0;
    for (const [name, analyser] of meter.analysers) {
      const value = rms(analyser, meter.samples);
      if (name === "mic" && currentCall?.mic.held && value > 0.018) meter.micAt = now;
      loudest = Math.max(loudest, value);
    }
    const hearing = Boolean(currentCall?.mic.held && now - meter.micAt < 300);
    if (meter.hearing !== hearing) {
      meter.hearing = hearing;
      renderMic(currentCall);
    }
    // -60 dB (silence) to -10 dB (loud speech) maps to 0 to 1; it rises at once and falls over a few frames.
    const level = Math.min(1, Math.max(0, (20 * Math.log10(loudest || 1e-9) + 60) / 50));
    meter.level = Math.max(level, meter.level * 0.85);
    if (Math.abs(meter.level - meter.shown) > 0.004) {
      meter.shown = meter.level;
      const level = meter.level.toFixed(3);
      voiceOrb?.style.setProperty("--level", level);
      pinned.view?.orb.style.setProperty("--level", level);
    }
    meter.frame = meter.win.requestAnimationFrame(meter.tick);
  };
  meter.frame = meter.win.requestAnimationFrame(meter.tick);
}

/** Raw RMS on each media track, also sampled when animation frames are suspended. */
export function streamLevel(name) {
  const analyser = meter?.analysers.get(name);
  if (!analyser || meter.context.state !== "running") return null;
  analyser.getFloatTimeDomainData(meter.samples);
  let sum = 0;
  for (const sample of meter.samples) sum += sample * sample;
  return Math.sqrt(sum / meter.samples.length);
}

/** The browser can pause animation frames in the hidden tab while the pinned window stays visible. */
function moveMeter(win) {
  if (!meter || meter.win === win) return;
  meter.win.cancelAnimationFrame(meter.frame);
  meter.win = win;
  meter.frame = win.requestAnimationFrame(meter.tick);
}

/** Add a stream to the meter. It is never connected to the speakers, so nothing plays twice. */
export function measureLevel(name, stream) {
  if (!meter) return;
  try {
    const analyser = meter.context.createAnalyser();
    analyser.fftSize = meter.samples.length;
    meter.context.createMediaStreamSource(stream).connect(analyser);
    // A reconnect brings a new remote stream: it replaces the old one's analyser.
    meter.analysers.get(name)?.disconnect();
    meter.analysers.set(name, analyser);
  } catch (error) {
    console.warn("Could not measure a voice level.", error);
  }
}

/** Short, quiet earcons and a buzz, behind the "Sounds and vibration" setting. */
const CUES = { connect: [660, 880], listen: [880], end: [660, 440], wait: [520, 520] };
let cueContext = null;
export function cue(kind) {
  if (!cuesEnabled()) return;
  navigator.vibrate?.(kind === "end" ? [25, 40, 25] : 20);
  try {
    cueContext ??= new AudioContext();
    void cueContext.resume();
    let at = cueContext.currentTime + 0.02;
    for (const frequency of CUES[kind]) {
      const tone = cueContext.createOscillator();
      const gain = cueContext.createGain();
      tone.frequency.value = frequency;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.05, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.09);
      tone.connect(gain).connect(cueContext.destination);
      tone.start(at);
      tone.stop(at + 0.1);
      at += 0.11;
    }
  } catch (error) {
    console.warn("Could not play a sound cue.", error);
  }
}

export function stopLevels() {
  if (!meter) return;
  meter.win.cancelAnimationFrame(meter.frame);
  void meter.context.close();
  meter = null;
  voiceOrb?.style.setProperty("--level", "0");
}

/** The floating orb can attach to its own window and call the returned function when it closes. */
export function attachVoiceKeys(win) {
  return bindVoiceKeys(win, {
    ...hooks, getCall: () => currentCall, preferences: () => voiceShortcuts,
    beginTalking: options => beginTalkingIn(win, options),
  });
}

function beginTalkingIn(win, options) {
  if (!hooks.beginTalking(options)) return false;
  talkWindow = win;
  return true;
}

function attachTalkButton(button, handsFreeAction, signal) {
  const win = button.ownerDocument.defaultView;
  let held = null;
  let pointerGesture;
  button.addEventListener("click", event => {
    if (event.detail && (pointerGesture?.call !== currentCall || pointerGesture?.generation !== currentCall?.mic.gesture ||
        pointerGesture?.switching !== currentCall?.mic.switching)) return;
    if (currentCall?.mic.switching) {
      if (button !== callButton) handsFreeAction();
      return;
    }
    if (!currentCall) void hooks.startCall();
    else if (currentCall.mic.ptt && currentCall.mic.userMuted) hooks.setMuted(false);
    else if (!currentCall.mic.ptt) handsFreeAction();
    else if (voiceShortcuts.mode === "tap") {
      if (currentCall.mic.held) hooks.endTalking(true);
      else beginTalkingIn(win);
    }
  }, { signal });
  button.addEventListener("pointerdown", event => {
    pointerGesture = { call: currentCall, generation: currentCall?.mic.gesture, switching: currentCall?.mic.switching };
    if (voiceShortcuts.mode !== "hold" || event.button !== 0 || !event.isPrimary || !beginTalkingIn(win)) return;
    held = { id: event.pointerId, turn: currentCall.turn };
    button.setPointerCapture(event.pointerId);
  }, { signal });
  function release(event, send) {
    if (held?.id !== event.pointerId) return;
    const { turn } = held;
    held = null;
    if (pointerGesture?.generation === currentCall?.mic.gesture && currentCall?.turn === turn) hooks.endTalking(send);
  }
  button.addEventListener("pointerup", event => {
    const hit = button.ownerDocument.elementFromPoint(event.clientX, event.clientY);
    release(event, button.contains(hit));
  }, { signal });
  button.addEventListener("lostpointercapture", event => release(event, false), { signal });
}

attachTalkButton(callButton, () => hooks.setMuted(!currentCall.mic.userMuted));
function attachOrb(orb, signal) {
  attachTalkButton(orb, () => {
    if (canStop(currentCall)) hooks.stopSidekick();
    else if (currentCall.link === "live" && !currentCall.mic.switching) hooks.setMuted(!currentCall.mic.userMuted);
  }, signal);
}
if (voiceOrb) attachOrb(voiceOrb);
document.querySelector("#stop-reply").addEventListener("click", () => {
  if (currentCall && canStop(currentCall)) hooks.stopSidekick();
});
stopVoiceButton.addEventListener("click", () => hooks.stopCall());
retryButton.addEventListener("click", () => {
  if (!currentCall) void hooks.startCall();
});

audioUnlock.addEventListener("click", () => {
  if (currentCall) playSpeaker(currentCall);
});
// Draw the idle state at load, so data-voice-state is always set.
render(null);
keyboardHint.addEventListener("change", () => render(currentCall));
