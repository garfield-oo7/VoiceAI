import { gate } from "./auth.js";
import { setupLibrary } from "./library.js";
import { BRAND, demo } from "./shared.js";
import { releaseCamera, showCameraMessage, startCamera, updateCamera, cameraRequested } from "./camera.js";
import { activeConversation, closeConversation, connectStore } from "./store.js";
import {
  addTranscript, connectUi, renderHistory, renderMemories, renderTranscriptState, selectedSession, setSidebar, showChat,
  showConversation, syncHistoryView,
} from "./ui.js";
import {
  attachments, cancelText, dropAttachments, sendText, setTextStatus, shareWithCall, textRequest, updateSendButton,
} from "./chat.js";
import {
  applySettings, beginTalking, connectCall, endTalking, linkLost, resumeCall, setMuted, startCall, stopCall,
  stopSidekick, suspendCall, warmCall,
} from "./live/call.js";
import { connectSettings } from "./settings.js";
import { connectStage, retakeScreen, setStatus } from "./live/stage.js";
import { refreshSoundOutputs } from "./live/transport.js";

const callButton = document.querySelector("#call");
const message = document.querySelector("#message");
const attachButton = document.querySelector("#attach");
const chat = document.querySelector("#chat");
const suggestions = document.querySelector("#suggestions");
const demoCamera = document.querySelector("#demo-camera");
const cameraInputs = document.querySelectorAll('input[name="camera"]');
const transcript = document.querySelector("#transcript");
const pastChat = document.querySelector("#past-chat");
const newChat = document.querySelector("#new-chat");

// Nothing below reaches the server (a warm voice session included) until this device is signed in.
await gate();

connectStore({ renderHistory, renderMemories });
connectUi({
  answer(answer) {
    if (!textRequest && !demo) void sendText(answer);
  },
  resetConversation,
});
connectCall({ shareWithCall });
connectSettings({ changed: applySettings });
connectStage({ startCall, stopCall, beginTalking, endTalking, stopSidekick, setMuted });

document.querySelector("#wordmark").textContent = BRAND;
document.querySelector("#chat-wordmark").textContent = BRAND;

// The page's only lifecycle listeners. Into the back-forward cache, a call is suspended and resumes on return;
// leaving for good ends it.
window.addEventListener("pagehide", (event) => {
  if (event.persisted) suspendCall();
  else stopCall();
  cancelText();
  setTextStatus();
  updateSendButton();
  releaseCamera();
});
window.addEventListener("pageshow", (event) => {
  updateCamera();
  if (event.persisted) resumeCall();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  warmCall();
  retakeScreen();
});
window.addEventListener("offline", () => linkLost());

function resetConversation() {
  stopCall();
  closeConversation();
  dropAttachments(attachments);
  cancelText();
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

setupLibrary({ chat, setSidebar });
// A reload keeps the conversation this tab was in; the next call replays it without a greeting.
if (activeConversation && !demo) showConversation(activeConversation);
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
warmCall();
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
