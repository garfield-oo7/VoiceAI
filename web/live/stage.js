import { audioUnlock, currentCall, playSpeaker } from "./transport.js";

const status = document.querySelector("#status");
const cameraScreen = document.querySelector("#camera-screen");
const callButton = document.querySelector("#call");
const stopVoiceButton = document.querySelector("#stop-voice");
const voiceHint = document.querySelector("#voice-hint");
const voiceOrb = document.querySelector("#voice-orb");

/** Call actions app.js registers at boot, so the controls never import the call. */
const hooks = {};
export function connectStage({ startCall, stopCall, beginTalking, endTalking }) {
  Object.assign(hooks, { startCall, stopCall, beginTalking, endTalking });
}

const LABELS = {
  permission: "Connecting…", connecting: "Connecting…", reconnecting: "Reconnecting…", hearing: "Listening…",
  thinking: "Thinking…", searching: "Checking the web…", speaking: "Sidekick is speaking…", muted: "Muted",
};
/** The message shown when no call is live: why the last one ended, or nothing. */
let notice = { message: "", state: "idle" };

/** What the call is doing, for the screen. First match wins; searching and speaking overlap, and speaking shows. */
export function voiceState(call) {
  if (!call) return "idle";
  if (call.link !== "live") return call.link;
  const { turn, mic } = call;
  if (call.heard || (turn?.origin === "ptt" && mic.held)) return "hearing";
  if (call.output) return "speaking";
  if (turn?.phase === "searching") return "searching";
  if (turn?.phase === "settling" || turn?.phase === "thinking") return "thinking";
  if (mic.userMuted) return "muted";
  return "listening";
}

/** The only writer of the voice state, the status line and the orb's label. */
export function render(call) {
  const state = voiceState(call);
  const idle = state === "idle" || state === "ended";
  const label = state === "listening" ? (call.mic.ptt ? "Hold to talk" : "Listening") : LABELS[state];
  const message = idle ? notice.message : call.notice ?? label;
  cameraScreen.dataset.voiceState = state;
  status.textContent = message;
  status.dataset.state = idle ? notice.state : call.notice ? "error" : /^(permission|connecting|reconnecting)$/.test(state) ? "connecting" : "live";
  status.dataset.speaking = String(state === "speaking");
  if (!voiceOrb) return;
  voiceOrb.setAttribute("aria-label", idle ? "Start voice" : label);
  voiceOrb.title = voiceOrb.getAttribute("aria-label");
}

/** Show a message: during a call it is an error notice until the next turn; otherwise it stays until the next call. */
export function setStatus(message, state = "live") {
  if (currentCall) currentCall.notice = message;
  else notice = { message, state };
  render(currentCall);
}

export function setCallActive(active) {
  const hold = active && currentCall.mic.ptt;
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

callButton.addEventListener("click", () => {
  if (!currentCall) void hooks.startCall();
  else if (!currentCall.mic.ptt) hooks.stopCall();
});
stopVoiceButton.addEventListener("click", () => hooks.stopCall());

callButton.addEventListener("pointerdown", (event) => {
  if (event.button === 0 && event.isPrimary && hooks.beginTalking()) callButton.setPointerCapture(event.pointerId);
});
callButton.addEventListener("pointerup", (event) => {
  if (callButton.hasPointerCapture(event.pointerId)) hooks.endTalking(true);
});
callButton.addEventListener("lostpointercapture", () => hooks.endTalking(false));
callButton.addEventListener("keydown", (event) => {
  if (event.key !== " " || !currentCall?.mic.ptt) return;
  event.preventDefault();
  if (!event.repeat) hooks.beginTalking();
});
callButton.addEventListener("keyup", (event) => {
  if (event.key !== " " || !currentCall?.mic.ptt) return;
  event.preventDefault();
  hooks.endTalking(true);
});
callButton.addEventListener("blur", () => hooks.endTalking(false));
window.addEventListener("blur", () => hooks.endTalking(false));

voiceOrb?.addEventListener("click", () => {
  if (currentCall?.mic.ptt) return;
  callButton.click();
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
