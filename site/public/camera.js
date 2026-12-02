import { api } from "./auth.js";
import { API, JPEG_PREFIX, demo, stopTracks } from "./shared.js";
import { fitScreenJpeg } from "./live/screen.js";

const POLL_INTERVAL_MS = 1_000;
/** A XIAO image older than this is called out: the board has stopped sending, so Sidekick sees the past. */
const XIAO_STALE_MS = 5_000;
const SOURCE_NAMES = { phone: "This device", xiao: "XIAO" };
const FRAME_WIDTH = 640;
const CAMERA_ID_KEY = "sidekick.cameraId";
const FACING_KEY = "sidekick.facing";

let video = document.querySelector("#phone-camera");
const image = document.querySelector("#xiao-camera");
const cameraPanel = document.querySelector("#camera-panel");
const cameraToggle = document.querySelector("#camera-toggle");
const cameraStart = document.querySelector("#camera-start");
const cameraMessage = document.querySelector("#camera-message");
const cameraInputs = document.querySelectorAll('input[name="camera"]');
const cameraDevice = document.querySelector("#camera-device");
const flipCamera = document.querySelector("#flip-camera");
const shutterFlash = document.querySelector("#shutter-flash");
const seeing = document.querySelector("#camera-seeing");
const seeingText = document.querySelector("#camera-seeing-text");
const seeingSource = document.querySelector("#camera-seeing-source");
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d");
const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/i.test(navigator.userAgent));
const mobileCamera = ios || navigator.userAgentData?.mobile || /Android/i.test(navigator.userAgent);

const screenChoice = document.querySelector('.source input[value="screen"]');
const screenShortcut = document.querySelector("#share-screen");
const screenChip = document.querySelector("#screen-chip");
const screenStatus = document.querySelector("#screen-status");
const screenHandle = "sidekick-screen";
try {
  navigator.mediaDevices?.setCaptureHandleConfig?.({ handle: screenHandle, permittedOrigins: [location.origin] });
} catch { /* Embedded pages can lack permission to publish a capture handle. */ }
// iOS keeps the screenshot picker until app-switch capture is verified on a device.
export const canShareScreen = !ios && typeof navigator.mediaDevices?.getDisplayMedia === "function";
screenChoice.closest("label").hidden = screenShortcut.hidden = !canShareScreen;

export let camera = null;
export let cameraRequested = false;
export let visualActive = false;
export const visualChanges = new EventTarget();
function updateVisualSource() {
  // XIAO stays selected between polls once it has supplied its first image.
  const active = Boolean(camera?.hasImage || (!camera?.failed && camera?.stream?.getVideoTracks().some(t => t.readyState === "live")));
  if (active === visualActive || (!active && camera?.opening)) return;
  visualActive = active;
  visualChanges.dispatchEvent(new Event("change"));
}
/** The source ready for the next question, or the reason a frame is unavailable. */
export function captureStatus() {
  if (!camera?.source) return { reason: camera?.ended || "" };
  if (camera.pause || cameraMessage.textContent) return { reason: camera.pause || cameraMessage.textContent };
  if (camera.source === "xiao") {
    if (camera.hasImage && camera.ageMs <= XIAO_STALE_MS) return { name: "XIAO camera" };
    return { reason: "Waiting for a fresh XIAO image." };
  }
  const track = camera.stream?.getVideoTracks()[0];
  if (track?.muted) return { reason: "Capture paused." };
  if (track?.readyState !== "live" || video.readyState < 2) return { reason: "Waiting for a picture." };
  return { name: camera.label || track.label || "Device camera" };
}

function captureChanged() {
  visualChanges.dispatchEvent(new Event("status"));
}
video.addEventListener("loadeddata", captureChanged);
let cameraAccessGranted = false;
let cameraDeviceId = "";
let preferredFacing = "";
try {
  cameraDeviceId = localStorage.getItem(CAMERA_ID_KEY) || "";
  const facing = localStorage.getItem(FACING_KEY);
  if (facing === "user" || facing === "environment") preferredFacing = facing;
} catch {}

export function showCameraMessage(message, canStart = false) {
  cameraMessage.textContent = message;
  const enabled = demo || cameraRequested;
  cameraPanel.hidden = !enabled;
  cameraToggle.setAttribute("aria-pressed", String(enabled));
  const stopLabel = camera?.failed ? "Close preview" : camera?.opening ? "Cancel capture" : camera?.source === "screen" ? "Stop sharing your screen" : "Turn off camera";
  cameraToggle.setAttribute("aria-label", enabled ? stopLabel : "Turn on camera");
  cameraToggle.title = cameraToggle.getAttribute("aria-label");
  cameraToggle.disabled = demo;
  cameraStart.hidden = !enabled || !message;
  cameraStart.disabled = !canStart;
  flipCamera.hidden = !demo && camera?.source !== "phone";
  flipCamera.disabled = demo || Boolean(message) || (!mobileCamera && cameraDevice.options.length < 3);
  renderSeeing();
  updateVisualSource();
  captureChanged();
}

/** The "Sidekick can see" badge on the preview: shown while a picture is there to send, with its source and age. */
function renderSeeing() {
  const source = camera?.source;
  const showing = !demo && Boolean(SOURCE_NAMES[source]) && !cameraMessage.textContent;
  seeing.hidden = !showing;
  if (!showing) return;
  const stale = source === "xiao" && camera.ageMs > XIAO_STALE_MS;
  seeing.dataset.stale = String(stale);
  seeingText.textContent = stale ? `XIAO image is ${Math.round(camera.ageMs / 1000)} s old` : "Sidekick can see";
  seeingSource.textContent = stale ? "" : ` · ${SOURCE_NAMES[source]}`;
}

export function flashShutter() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  shutterFlash.getAnimations().forEach((animation) => animation.cancel());
  shutterFlash.animate([{ opacity: .26 }, { opacity: 0 }], { duration: 140, easing: "ease-out" });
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

export async function updateCamera(retry = false) {
  if (demo) return;
  const source = cameraRequested ? document.querySelector('input[name="camera"]:checked').value : null;
  const usePhone = source === "phone";
  const deviceId = usePhone ? cameraDeviceId : "";
  const facing = mobileCamera && !deviceId ? preferredFacing : "";
  if (camera?.source === source && camera.usePhone === usePhone && camera.deviceId === deviceId &&
      camera.facing === facing && !(retry && camera.failed)) return;

  clearTimeout(camera?.timer);
  camera?.frames?.abort();
  screenChip.hidden = true;
  stopTracks(camera?.stream);
  video.srcObject = null;
  video.hidden = true;
  image.hidden = true;
  image.removeAttribute("src");
  cameraDevice.hidden = source !== "phone" || cameraDevice.options.length < 3;

  const preview = { source, usePhone, deviceId, facing, opening: Boolean(source) };
  camera = preview;
  visualChanges.dispatchEvent(new Event("sourcechange"));
  if (source === "screen") {
    return openScreen(preview);
  }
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
    preview.opening = false;
    preview.stream = stream;
    cameraAccessGranted = true;
    const track = stream.getVideoTracks()[0];
    for (const type of ["mute", "unmute"]) track.addEventListener(type, () => {
      if (camera === preview) visualChanges.dispatchEvent(new Event("sourcechange"));
      captureChanged();
    });
    track.addEventListener("ended", () => {
      if (camera !== preview) return;
      preview.opening = false;
      preview.failed = true;
      visualChanges.dispatchEvent(new Event("sourcechange"));
      showCameraMessage("Camera disconnected. Tap to retry.", true);
    });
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
    preview.opening = false;
    preview.failed = true;
    const blocked = error.name === "NotAllowedError" || error.name === "SecurityError";
    showCameraMessage(blocked ? "Camera blocked. Allow it in your browser settings." : "Camera unavailable. Tap to retry.", true);
  }
}

function screenPause(track) {
  if (track.getCaptureHandle?.()?.handle === screenHandle ||
      (track.getSettings().displaySurface === "browser" && track.label.includes(document.title))) {
    return "Screen sharing paused. Choose a tab other than Sidekick.";
  }
  if (track.muted || track.readyState !== "live") return "Screen sharing paused. The shared view is unavailable.";
  return "";
}

function screenLabel(track) {
  const surface = track.getSettings().displaySurface;
  const fallback = { browser: "Shared tab", window: "Shared window", monitor: "Shared screen" };
  const label = track.label?.trim();
  return !label || /^(?:[a-z-]+:\/\/|(?:screen|window|monitor|tab)[: #_-]*[\da-f:-]*$)/i.test(label)
    ? fallback[surface] || "Shared screen" : label;
}

function refreshScreen(preview, switched = false) {
  if (camera !== preview || !preview.track) return;
  const pause = screenPause(preview.track);
  const label = screenLabel(preview.track);
  if (pause === preview.pause && label === preview.label && !switched) return;
  preview.frames?.abort();
  preview.frames = pause ? null : new AbortController();
  preview.revision = {};
  preview.label = label;
  preview.pause = pause;
  // A video element can retain the last source's decoded pixels after a track switch.
  // A fresh player starts with no frame, even if grabFrame is unavailable.
  const fresh = video.cloneNode(false);
  video.replaceWith(fresh);
  video.srcObject = null;
  video = fresh;
  video.addEventListener("loadeddata", captureChanged);
  video.hidden = Boolean(pause);
  if (!pause) {
    video.srcObject = preview.stream;
    void video.play().catch(() => {});
  }
  screenChip.dataset.source = pause ? label + " · " + pause : label;
  screenChip.hidden = false;
  screenStatus.textContent = label + " · " + (pause || "Snapshots go with each question");
  visualChanges.dispatchEvent(new Event("sourcechange"));
  showCameraMessage("");
}

async function openScreen(preview) {
  showCameraMessage("Choose a tab, window or screen…");
  visualChanges.dispatchEvent(new CustomEvent("screenpicker", { detail: preview }));
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true, audio: false, selfBrowserSurface: "exclude",
    });
    if (camera !== preview) return stopTracks(stream);
    preview.opening = false;
    preview.stream = stream;
    const [track] = stream.getVideoTracks();
    preview.track = track;
    if (!track || track.readyState === "ended") return stopScreen(true);
    track.addEventListener("ended", () => { if (camera === preview) stopScreen(true); });
    track.addEventListener("mute", () => refreshScreen(preview));
    track.addEventListener("unmute", () => refreshScreen(preview));
    track.addEventListener("capturehandlechange", () => refreshScreen(preview, true));
    video.classList.remove("is-mirrored");
    refreshScreen(preview);
    visualChanges.dispatchEvent(new CustomEvent("screengranted", { detail: preview }));
    return preview;
  } catch (error) {
    if (camera !== preview) return;
    preview.frames?.abort();
    stopTracks(preview.stream);
    video.srcObject = null;
    video.hidden = screenChip.hidden = true;
    preview.track = null;
    preview.opening = false;
    preview.failed = true;
    showCameraMessage(error.name === "NotAllowedError" ? "Screen sharing was cancelled or denied." : "Screen sharing didn’t start. Try again.", true);
  }
}

export function stopScreen(ended = false) {
  if (camera?.source !== "screen") return;
  cameraRequested = false;
  document.querySelector('input[name="camera"][value="phone"]').checked = true;
  void updateCamera();
  if (ended === true) {
    camera.ended = "Screen sharing ended.";
    captureChanged();
  }
}

export function screenFrameSignal() {
  if (camera?.source !== "screen") return null;
  refreshScreen(camera);
  return camera.frames?.signal;
}

export function screenJpeg(source, width, height, budget) {
  return fitScreenJpeg(width, height, budget, (w, h) => {
    canvas.width = w;
    canvas.height = h;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, w, h);
    context.drawImage(source, 0, 0, w, h);
    return canvas.toDataURL("image/jpeg", 0.82);
  });
}

// grabFrame can stall in a background tab. Fall back to the playing video and close any late bitmap.
export async function captureScreenFrame(budget, signal) {
  if (!signal || signal.aborted) return null;
  const track = camera.track;
  if (globalThis.ImageCapture?.prototype.grabFrame) {
    let timer, expired = false, bitmap;
    try {
      const grab = new ImageCapture(track).grabFrame().then(frame => {
        if (!expired) return frame;
        frame.close();
      });
      bitmap = await Promise.race([grab, new Promise(resolve => { timer = setTimeout(resolve, 500); })]);
      if (bitmap && signal === screenFrameSignal()) return screenJpeg(bitmap, bitmap.width, bitmap.height, budget);
    } catch { /* The browser may implement grabFrame only for cameras. */ }
    finally {
      expired = true;
      clearTimeout(timer);
      bitmap?.close();
    }
  }
  if (signal !== screenFrameSignal() || video.readyState < 2) return null;
  return screenJpeg(video, video.videoWidth, video.videoHeight, budget);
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
  const poll = async () => {
    if (camera !== preview) return;
    try {
      const response = await api(API.frameStatus, { cache: "no-store" });
      preview.ageMs = response.ok ? (await response.json()).ageMs : null;
    } catch {
      preview.ageMs = null;
    }
    if (camera === preview) image.src = API.frame + "?t=" + Date.now();
  };
  image.onload = () => {
    if (camera !== preview) return;
    preview.opening = false;
    preview.hasImage = true;
    image.hidden = false;
    showCameraMessage("");
    preview.timer = setTimeout(poll, POLL_INTERVAL_MS);
  };
  image.onerror = () => {
    if (camera !== preview) return;
    preview.opening = false;
    image.hidden = true;
    showCameraMessage("Waiting for the XIAO camera…");
    preview.timer = setTimeout(poll, POLL_INTERVAL_MS);
  };
  poll();
}

export function captureFrame(maxImageLength = Infinity) {
  if (camera?.source === "screen" || !captureStatus().name) return null;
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

export function startCamera() {
  cameraRequested = true;
  void updateCamera(true);
}

/** Stop the preview and its polling, as the page goes away. */
export function releaseCamera() {
  stopScreen();
  clearTimeout(camera?.timer);
  stopTracks(camera?.stream);
  camera = null;
  updateVisualSource();
  captureChanged();
}

export function chooseScreen() {
  screenChoice.checked = true;
  cameraRequested = true;
  return updateCamera(true);
}
export function stopCapture() {
  if (camera?.source === "screen") return stopScreen();
  cameraRequested = false;
  void updateCamera();
}
document.querySelector("#stop-capture").addEventListener("click", stopCapture);
document.querySelector("#stop-screen").addEventListener("click", stopCapture);
cameraStart.addEventListener("click", startCamera);
cameraToggle.addEventListener("click", () => {
  if (camera?.source === "screen") return stopScreen();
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
