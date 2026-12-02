import { access, gate, leaving, signOut } from "./auth.js";
import { setupLibrary } from "./library.js";
import { BRAND, demo } from "./shared.js";
import { releaseCamera, stopScreen, showCameraMessage, updateCamera } from "./camera.js";
import { activeConversation, chatMemory, closeConversation, connectChatMemory, connectStore, forgetDevice } from "./store.js";
import {
  addTranscript, connectUi, renderHistory, renderMemories, renderTranscriptState, selectedSession, setSidebar, showChat,
  showConversation, syncHistoryView,
} from "./ui.js";
import {
  attachPinnedComposer, attachments, cancelText, dropAttachments, sendText, setTextStatus, shareWithCall, textRequest, updateSendButton,
} from "./chat.js";
import {
  applySettings, attachScreenshot, beginTalking, connectCall, endTalking, linkLost, resetVoiceMemory, resumeCall, setMuted, startCall, stopCall,
  stopSidekick, suspendCall, warmCall,
} from "./live/call.js";
import { connectSettings } from "./settings.js";
import { closePinnedOrb, connectStage, render, retakeScreen, setStatus } from "./live/stage.js";
import { currentCall, refreshSoundOutputs } from "./live/transport.js";

const callButton = document.querySelector("#call");
const message = document.querySelector("#message");
const attachButton = document.querySelector("#attach");
const chat = document.querySelector("#chat");
const demoCamera = document.querySelector("#demo-camera");
const cameraInputs = document.querySelectorAll('input[name="camera"]');
const transcript = document.querySelector("#transcript");
const pastChat = document.querySelector("#past-chat");
const newChat = document.querySelector("#new-chat");

// Nothing below reaches the server (a warm voice session included) until this device is signed in.
const signedInAs = await gate();
// The controls this host leaves out (style.css hides them): on the ChatGPT Site, attachments, Create, XIAO and the Library.
const hidden = new Set(access.hide);
document.documentElement.dataset.hide = [...hidden].join(" ");

connectStore({ renderHistory, renderMemories, kind: signedInAs });
if (signedInAs === "owner" && !demo) {
  let revision;
  let renderMemoryPanel;
  await connectChatMemory({ changed() {
    const nextRevision = chatMemory?.revision;
    const revised = nextRevision !== revision;
    const reset = revised && chatMemory?.resetSince(revision, activeConversation?.id);
    revision = nextRevision;
    if (revised) chatMemory?.abort();
    if (reset || chatMemory?.lostSource(textRequest?.memorySources)) {
      cancelText();
      setTextStatus();
      updateSendButton();
    }
    if (reset || chatMemory?.lostSource(currentCall?.memorySources)) resetVoiceMemory({ resume: !revised });
    renderMemoryPanel?.();
  } });
  if (chatMemory) {
    if (typeof BroadcastChannel === "function") {
      const authChanges = new BroadcastChannel("sidekick.owner-session");
      authChanges.onmessage = () => {
        chatMemory?.abort();
        cancelText();
        stopCall();
        location.reload();
      };
    }
    revision = chatMemory.revision;
    const { setupMemoryPanel } = await import("./chat-memory-panel.js");
    renderMemoryPanel = setupMemoryPanel();
  }
}
if (signedInAs !== "open") {
  const signOutButton = document.querySelector("#sign-out");
  signOutButton.textContent = signedInAs === "guest" ? "End guest session" : "Sign out";
  signOutButton.hidden = false;
  signOutButton.addEventListener("click", () => void (signedInAs === "guest" ? signOut() : askAndSignOut()));
}
if (signedInAs === "guest") {
  // The XIAO camera and the trip folder are the owner's; a guest's Library shares stay in their session.
  document.querySelector('input[name="camera"][value="xiao"]').closest("label").hidden = true;
  document.querySelector(".library-header > p").textContent = "Images you share stay in your guest session and are deleted when you leave.";
}
connectUi({
  answer(answer) {
    if (!textRequest && !demo) void sendText(answer);
  },
  resetConversation,
});
connectCall({ shareWithCall });
const screenshotInput = document.querySelector("#screenshot-input");
let screenshotCallSignal = null;
screenshotInput.addEventListener("click", () => {
  if (!currentCall && !demo) void startCall();
  screenshotCallSignal = currentCall?.abort.signal;
});
screenshotInput.addEventListener("change", () => {
  if (!screenshotCallSignal || screenshotCallSignal === currentCall?.abort.signal) {
    attachScreenshot(currentCall, screenshotInput.files[0]);
  }
  screenshotInput.value = "";
  screenshotCallSignal = null;
});
connectSettings({
  changed: applySettings,
  shortcutsChanged() {
    endTalking(false);
    render(currentCall);
  },
});
connectStage({ startCall, stopCall, beginTalking, endTalking, stopSidekick, setMuted, stopScreen, attachPinnedComposer });

document.querySelector("#wordmark").textContent = BRAND;
document.querySelector("#chat-wordmark").textContent = BRAND;

// The page's only lifecycle listeners. Into the back-forward cache, a call is suspended and resumes on return;
// leaving for good ends it. Last, a guest's session hears it may be leaving.
window.addEventListener("pagehide", (event) => {
  closePinnedOrb();
  if (event.persisted) suspendCall();
  else stopCall();
  cancelText();
  setTextStatus();
  updateSendButton();
  releaseCamera();
  leaving();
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
  if (!chat.hidden && pastChat.hidden) document.querySelector("#voice-orb").focus();
});

document.querySelector("#share-screen").addEventListener("click", () => {
  if (!demo && !currentCall) void startCall();
}, { capture: true });
const previewToggle = document.querySelector("#show-preview");
const preview = document.querySelector("#preview-pop");
function togglePreview(open) {
  preview.hidden = !open;
  previewToggle.setAttribute("aria-expanded", String(open));
}
previewToggle.addEventListener("click", () => togglePreview(preview.hidden));
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !preview.hidden) {
    togglePreview(false);
    previewToggle.focus();
  }
});
document.addEventListener("click", event => {
  if (!preview.hidden && !preview.contains(event.target) && !previewToggle.contains(event.target)) togglePreview(false);
});

const typeToggle = document.querySelector("#type-toggle");
const composer = document.querySelector("#composer");
typeToggle.addEventListener("click", () => {
  composer.hidden = !composer.hidden;
  typeToggle.setAttribute("aria-expanded", String(!composer.hidden));
  typeToggle.textContent = composer.hidden ? "Type instead" : "Close keyboard";
  if (!composer.hidden) message.focus();
});
document.querySelector("#last-image").addEventListener("click", () => {
  const image = currentCall?.questionVisual?.image;
  if (!image) return;
  const dialog = document.querySelector("#frame-viewer");
  dialog.querySelector("img").src = image;
  dialog.showModal();
});

if (hidden.has("library")) {
  if (location.hash === "#library") history.replaceState(null, "", "#chat");
} else {
  setupLibrary({ chat, setSidebar });
}
// A reload keeps the conversation this tab was in; the next call replays it without a greeting.
if (activeConversation && !demo) showConversation(activeConversation);
setSidebar(false);

if (selectedSession() && !history.state?.sidekickConversation) {
  const destination = location.hash;
  history.replaceState(null, "", "#chat");
  history.pushState({ sidekickConversation: true }, "", destination);
}
const settings = document.querySelector("#settings");
const settingsLink = document.querySelector("#settings-link");
settingsLink.addEventListener("click", () => setSidebar(false));
// Safari asks to close a floating video even for a same-page anchor navigation.
for (const link of document.querySelectorAll('a[href="#settings"], a[href="#chat"], a[href="#library"]')) {
  link.addEventListener("click", event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (location.hash === link.hash) return;
    const oldURL = location.href;
    history.pushState(null, "", link.hash);
    window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL, newURL: location.href }));
  });
}
function syncRoute() {
  const open = location.hash === "#settings";
  if (open || !settings.hidden) {
    settings.hidden = !open;
    chat.hidden = open || location.hash === "#library";
    setSidebar(false);
    if (open) {
      settingsLink.setAttribute("aria-current", "page");
      document.querySelector("#settings-title").focus({ preventScroll: true });
    } else {
      settingsLink.removeAttribute("aria-current");
      if (location.hash === "#chat") document.querySelector(".settings-shortcut").focus({ preventScroll: true });
    }
  }
  if (selectedSession()) history.replaceState({ sidekickConversation: true }, "");
  syncHistoryView();
}
window.addEventListener("hashchange", syncRoute);
syncRoute();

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

/**
 * Signing out on a shared browser decides whether this person's chats and scrapbook stay on this device. Keeping
 * them is the default; Escape stays signed in.
 */
function askAndSignOut() {
  const dialog = document.querySelector("#forget-device");
  dialog.returnValue = "";
  dialog.addEventListener("close", async () => {
    if (!dialog.returnValue) return;
    if (dialog.returnValue === "remove") await forgetDevice();
    await signOut();
  }, { once: true });
  dialog.showModal();
}
