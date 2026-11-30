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

export function setStatus(message, state = "live") {
  status.textContent = message;
  status.dataset.state = state;
  cameraScreen.dataset.voiceState = currentCall?.playing ? "speaking" : currentCall?.hearingSpeech ? "listening" : "idle";
}

export function setCallActive(active) {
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

callButton.addEventListener("click", () => {
  if (!currentCall) void hooks.startCall();
  else if (!currentCall.pushToTalk) hooks.stopCall();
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
  if (event.key !== " " || !currentCall?.pushToTalk) return;
  event.preventDefault();
  if (!event.repeat) hooks.beginTalking();
});
callButton.addEventListener("keyup", (event) => {
  if (event.key !== " " || !currentCall?.pushToTalk) return;
  event.preventDefault();
  hooks.endTalking(true);
});
callButton.addEventListener("blur", () => hooks.endTalking(false));
window.addEventListener("blur", () => hooks.endTalking(false));

voiceOrb?.addEventListener("click", () => {
  if (currentCall?.pushToTalk) return;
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
