import { cuesEnabled } from "../settings.js";
import { renderCallView } from "../ui.js";
import { audioUnlock, currentCall, playSpeaker } from "./transport.js";

const status = document.querySelector("#status");
const cameraScreen = document.querySelector("#camera-screen");
const callButton = document.querySelector("#call");
const stopVoiceButton = document.querySelector("#stop-voice");
const voiceOrb = document.querySelector("#voice-orb");
const retryButton = document.querySelector("#retry-call");

/** Call actions app.js registers at boot, so the controls never import the call. */
const hooks = {};
export function connectStage({ startCall, stopCall, beginTalking, endTalking, stopSidekick, setMuted }) {
  Object.assign(hooks, { startCall, stopCall, beginTalking, endTalking, stopSidekick, setMuted });
}

const LABELS = {
  permission: "Allow the microphone…", connecting: "Connecting…", reconnecting: "Reconnecting…", hearing: "Listening…",
  thinking: "Thinking…", searching: "Checking the web…", speaking: "Sidekick is speaking…", muted: "Muted",
};
/** The states in which a tap on the orb stops Sidekick (hands-free). */
const STOPPABLE = new Set(["thinking", "searching", "speaking"]);
const finePointer = matchMedia("(pointer: fine)");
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
  if (call.heard || (turn?.origin === "ptt" && mic.held)) return "hearing";
  if (call.output?.playing) return "speaking";
  if (turn?.phase === "searching") return "searching";
  if (turn?.phase === "settling" || turn?.phase === "thinking") return "thinking";
  if (mic.userMuted) return "muted";
  return "listening";
}

function setLabel(button, label) {
  button.setAttribute("aria-label", label);
  button.title = label;
}

/**
 * The only writer of the voice state, the status line and the call controls. #call starts a call, then is Mute
 * (hands-free) or hold to talk (push to talk); End ends it; the orb's label names what a tap on it does.
 */
export function render(call) {
  const state = voiceState(call);
  holdScreen(call);
  const idle = state === "idle" || state === "ended";
  const ptt = Boolean(call?.mic.ptt);
  const listening = ptt ? (finePointer.matches ? "Hold Space to talk" : "Hold to talk") : "Listening";
  const label = state === "listening" ? listening : LABELS[state];
  const message = idle ? notice.message : call.notice ?? label;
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

  const muted = Boolean(call?.mic.userMuted);
  callButton.dataset.hold = String(ptt);
  callButton.classList.toggle("live", Boolean(call) && !muted);
  callButton.classList.toggle("muted", muted);
  callButton.classList.toggle("recording", Boolean(call?.mic.held));
  if (call && !ptt) callButton.setAttribute("aria-pressed", String(muted));
  else callButton.removeAttribute("aria-pressed");
  if (call) callButton.setAttribute("aria-keyshortcuts", ptt ? "Space" : "M");
  else callButton.removeAttribute("aria-keyshortcuts");
  setLabel(callButton, !call ? "Start voice" : ptt ? "Hold to talk" : muted ? "Unmute microphone" : "Mute microphone");
  stopVoiceButton.hidden = !call;
  if (!voiceOrb) return;
  const action = !call ? "Start voice" : ptt ? "Hold to talk" : STOPPABLE.has(state) ? "Stop Sidekick" : null;
  setLabel(voiceOrb, action ?? label);
  if (action) voiceOrb.removeAttribute("aria-disabled");
  else voiceOrb.setAttribute("aria-disabled", "true");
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
  meter = { context, analysers: new Map(), samples: new Float32Array(1024), level: 0, shown: 0, frame: 0 };
  const tick = () => {
    let loudest = 0;
    for (const analyser of meter.analysers.values()) {
      loudest = Math.max(loudest, rms(analyser, meter.samples));
    }
    // -60 dB (silence) to -10 dB (loud speech) maps to 0 to 1; it rises at once and falls over a few frames.
    const level = Math.min(1, Math.max(0, (20 * Math.log10(loudest || 1e-9) + 60) / 50));
    meter.level = Math.max(level, meter.level * 0.85);
    if (Math.abs(meter.level - meter.shown) > 0.004) {
      meter.shown = meter.level;
      voiceOrb?.style.setProperty("--level", meter.level.toFixed(3));
    }
    meter.frame = requestAnimationFrame(tick);
  };
  meter.frame = requestAnimationFrame(tick);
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
  cancelAnimationFrame(meter.frame);
  void meter.context.close();
  meter = null;
  voiceOrb?.style.setProperty("--level", "0");
}

callButton.addEventListener("click", () => {
  if (!currentCall) void hooks.startCall();
  else if (!currentCall.mic.ptt) hooks.setMuted(!currentCall.mic.userMuted);
});
stopVoiceButton.addEventListener("click", () => hooks.stopCall());
retryButton.addEventListener("click", () => {
  if (!currentCall) void hooks.startCall();
});

callButton.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && event.isPrimary && hooks.beginTalking()) callButton.setPointerCapture(event.pointerId);
});
callButton.addEventListener("pointerup", (event) => {
  if (callButton.hasPointerCapture(event.pointerId)) hooks.endTalking(true);
});
callButton.addEventListener("lostpointercapture", () => hooks.endTalking(false));

/** Space holds to talk anywhere but where it types, follows a link or presses another button; M mutes (hands-free). */
const TYPING = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";
const SPACE_OWNERS = `${TYPING}, a[href], summary, button:not(#call, #voice-orb), [role='button']`;
let spaceHeld = false;
document.addEventListener("keydown", (event) => {
  const call = currentCall;
  if (!call || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === " " && call.mic.ptt && !event.target.closest?.(SPACE_OWNERS)) {
    event.preventDefault();
    if (!event.repeat && hooks.beginTalking()) spaceHeld = true;
  } else if (event.key.toLowerCase() === "m" && !call.mic.ptt && !event.repeat && !event.target.closest?.(TYPING)) {
    event.preventDefault();
    hooks.setMuted(!call.mic.userMuted);
  }
});
document.addEventListener("keyup", (event) => {
  if (event.key !== " " || !spaceHeld) return;
  event.preventDefault();
  spaceHeld = false;
  hooks.endTalking(true);
});
window.addEventListener("blur", () => {
  spaceHeld = false;
  hooks.endTalking(false);
});

voiceOrb?.addEventListener("click", () => {
  if (!currentCall) void hooks.startCall();
  else if (!currentCall.mic.ptt && STOPPABLE.has(voiceState(currentCall))) hooks.stopSidekick();
});
voiceOrb?.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && event.isPrimary && hooks.beginTalking()) voiceOrb.setPointerCapture(event.pointerId);
});
voiceOrb?.addEventListener("pointerup", (event) => {
  if (voiceOrb.hasPointerCapture(event.pointerId)) hooks.endTalking(true);
});
voiceOrb?.addEventListener("lostpointercapture", () => hooks.endTalking(false));

audioUnlock.addEventListener("click", () => {
  if (currentCall) playSpeaker(currentCall);
});
// Draw the idle state at load, so data-voice-state is always set.
render(null);
