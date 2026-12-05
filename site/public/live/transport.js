export const EVENT = {
  error: "error",
  sessionCreated: "session.created",
  sessionUpdated: "session.updated",
  updateSession: "session.update",
  speechStarted: "input_audio_buffer.speech_started",
  speechStopped: "input_audio_buffer.speech_stopped",
  committed: "input_audio_buffer.committed",
  userDelta: "conversation.item.input_audio_transcription.delta",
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
  outputItemDone: "response.output_item.done",
  createItem: "conversation.item.create",
  createResponse: "response.create",
  cancelResponse: "response.cancel",
  clearPlayback: "output_audio_buffer.clear",
  clearInput: "input_audio_buffer.clear",
  commitInput: "input_audio_buffer.commit",
};
export const ITEM = {
  message: "message",
  image: "input_image",
  text: "input_text",
  assistantText: "output_text",
  toolCall: "function_call",
  toolOutput: "function_call_output",
};
import { LIVE_MODEL } from "./live-session.js";
import { access, api } from "../auth.js";
import { API } from "../shared.js";

const SINK_KEY = "sidekick.sinkId";
const CONNECT_TIMEOUT_MS = 20_000;
const DISCONNECTED_GRACE_MS = 3_000;
/** A session minted ahead is used only with this much of its life left; one with no stated life counts as this long. */
const WARM_MARGIN_MS = 60_000;

export const speaker = document.querySelector("#speaker");
export const audioUnlock = document.querySelector("#audio-unlock");
const soundOutput = document.querySelector("#sound-output");
const soundPicker = document.querySelector("#sound-picker");
const mobileOutput = navigator.userAgentData?.mobile || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
const hasSoundPicker = !mobileOutput && typeof speaker.setSinkId === "function" && Boolean(navigator.mediaDevices);

/** The live call, or null. Only live/call.js sets it. */
export let currentCall = null;
export function setCurrentCall(call) {
  currentCall = call;
}

let preferredSink = "";
try {
  preferredSink = localStorage.getItem(SINK_KEY) || "";
} catch {}

export function playSpeaker(call) {
  speaker.play().then(() => {
    if (currentCall === call) audioUnlock.hidden = true;
  }, (error) => {
    if (currentCall === call && error.name !== "AbortError") audioUnlock.hidden = false;
  });
}

export async function refreshSoundOutputs() {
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

export function send(call, event) {
  if (currentCall !== call || call.channel?.readyState !== "open") return false;
  call.channel.send(JSON.stringify(event));
  return true;
}

export function sendConversationItem(call, role, content) {
  return send(call, {
    type: EVENT.createItem,
    item: { type: ITEM.message, role, content },
  });
}

/** An error whose message is already words a person can act on; a `final` one is not worth retrying. */
export function plain(message, { final = false } = {}) {
  return Object.assign(new Error(message), { plain: true, final });
}

/**
 * Why voice is over for this page, from a server that said so and asked not to retry (Sidekick closed or paused, or
 * signed out), or null. While it is set, no session is minted ahead.
 */
export let voiceRefused = null;
export function refuseVoice(message) {
  voiceRefused = message;
}

/** What went wrong starting or keeping a call, in words a person can act on. */
export function plainError(error) {
  if (error?.plain) return error.message;
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Microphone blocked. Allow the microphone for this site in your browser, then tap Retry.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No microphone found. Connect one, then tap Retry.";
    case "NotReadableError":
      return "Another app is using the microphone. Close it, then tap Retry.";
    case "TimeoutError":
      return "Connecting took too long. Check your internet connection, then tap Retry.";
  }
  if (!navigator.onLine) return "You're offline. Check your internet connection, then tap Retry.";
  // fetch rejects with a TypeError when the network fails ("Failed to fetch", "Load failed").
  if (error instanceof TypeError) return "Can't reach Sidekick. Check your internet connection, then tap Retry.";
  return "Sidekick couldn't connect. Tap Retry.";
}

export function openMic() {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

/** POST `body` to /session: its answer when it carries `field`, else the error to throw (a refusal is final). */
async function askSession(body, field, signal) {
  const response = await api(API.session, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const answer = await response.json().catch(() => ({}));
  if (response.ok && answer[field]) return answer;
  if (answer.final && answer.error) {
    refuseVoice(answer.error);
    throw plain(answer.error, { final: true });
  }
  if (body.kind === "live") throw plain(answer.error || "Could not start Live. Try again or turn off Live (beta).");
  // On the Site a 503 means Sidekick is unavailable for now: retrying would only ask again.
  if (response.status === 503 && access.voiceRelay) throw plain("Voice isn't available right now. Please try again later.", { final: true });
  throw plain(response.status === 503 ? "Voice isn't set up on this server yet." : "Sidekick couldn't start a voice session. Tap Retry.");
}

/** A client secret for a call the page opens with OpenAI itself (the Express server). */
function mintSession(options, signal) {
  return askSession(options, "value", signal);
}

/** A session minted before the tap, for the options it was minted with: Start then skips the mint (about 0.5 s). */
let warm = null;

/** Mint a session ahead for `options`, unless a fresh one for them is already held or on its way. */
export function warmSession(options) {
  // The Site opens each call itself from the page's offer, so there is nothing to make ahead.
  if (voiceRefused || access.voiceRelay || options.model === LIVE_MODEL) return;
  const key = JSON.stringify(options);
  if (warm?.key === key && Date.now() < warm.usableUntil) return;
  const entry = { key, usableUntil: Infinity, session: mintSession(options) };
  warm = entry;
  entry.session.then(({ expiresIn }) => {
    entry.usableUntil = Date.now() + Math.max(0, (Number.isFinite(expiresIn) ? expiresIn * 1000 : WARM_MARGIN_MS * 2) - WARM_MARGIN_MS);
  }, () => {
    if (warm === entry) warm = null;
  });
}

/** The session for a new call: the warm one when it matches and has life left (each is used once), else a new mint. */
function takeSession(options, signal) {
  const entry = warm;
  warm = null;
  if (entry?.key !== JSON.stringify(options) || Date.now() >= entry.usableUntil) return mintSession(options, signal);
  return entry.session.catch(() => mintSession(options, signal));
}

/** A Site call's settings are in effect: its first session.updated, or a session.created that already has its tools. */
export function hasSettings(event) {
  return event.type === EVENT.sessionUpdated || (event.type === EVENT.sessionCreated && Boolean(event.session?.tools?.length));
}

function settingsArrived(data, live) {
  try {
    const event = JSON.parse(data);
    return live ? event.type === "session.started" : hasSettings(event);
  } catch {
    return false;
  }
}

/**
 * Open a Realtime session on a new peer for `call`, on the session minted ahead unless `fresh`. On the Site
 * (`access.voiceRelay`) the offer goes to /session instead, which opens the call and answers with its SDP answer, its
 * id and how long it runs without a report; `onPaid` gets those as soon as they arrive, before the call is live. The session and the
 * offer start together, and the peer offers an audio sender with no track yet: the mic joins it by replaceTrack
 * whenever the caller has one, so a permission prompt never holds up the connection. `call.peer`, `call.channel` and `call.sender` are set at once, so stopping the call
 * closes them. Resolves when the data channel opens; rejects (plain words via plainError) on any failure before that.
 * After that, a lost connection is reported once through `onLost`. Every handler ignores a peer that is no longer the call's.
 */
async function gatheredOffer(peer, signal) {
  if (peer.iceGatheringState !== "complete") await new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", changed);
      signal.removeEventListener("abort", finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    const changed = () => { if (peer.iceGatheringState === "complete") finish(); };
    const timer = setTimeout(finish, 2000);
    peer.addEventListener("icegatheringstatechange", changed);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
  signal.throwIfAborted();
  return peer.localDescription.sdp;
}

export async function openPeer(call, { options, signal, beforeLiveOffer, onMessage, onTrack, onLost, onPaid, fresh = false }) {
  const live = !access.voiceRelay && options.model === LIVE_MODEL;
  const session = live || access.voiceRelay ? null : fresh ? mintSession(options, signal) : takeSession(options, signal);
  // It is awaited only after the offer is made; this keeps an early failure from reading as unhandled meanwhile.
  session?.catch(() => {});
  const peer = new RTCPeerConnection();
  const { sender } = peer.addTransceiver("audio", { direction: "sendrecv" });
  const channel = peer.createDataChannel(API.channel);
  Object.assign(call, { peer, channel, sender });
  const current = () => currentCall === call && call.peer === peer;
  let open = false;
  let lost = false;
  // On the Site the call's settings are applied just after the channel opens: nothing goes before they are.
  let configured = !access.voiceRelay && !live;
  let ready = () => {};
  peer.ontrack = (event) => {
    if (current()) onTrack(event);
  };
  channel.onmessage = ({ data }) => {
    if (!configured && settingsArrived(data, live)) {
      configured = true;
      ready();
    }
    if (current()) onMessage(data);
  };
  const opened = new Promise((resolve, reject) => {
    const fail = (reason) => {
      if (!open || !configured) reject(plain("The voice connection failed. Tap Retry."));
      // Reported until the call acts on it: a loss while it is not live yet (the mic prompt is up) is not latched.
      else if (!lost && current()) lost = onLost(reason) !== false;
    };
    ready = () => {
      if (open && configured) resolve();
    };
    channel.onopen = () => {
      open = true;
      ready();
    };
    channel.onclose = () => fail("channel closed");
    channel.onerror = () => fail("channel error");
    // "disconnected" often recovers by itself (a brief network blip), so it counts as lost only after a grace period.
    let grace;
    peer.onconnectionstatechange = () => {
      clearTimeout(grace);
      const state = peer.connectionState;
      if (state === "failed" || state === "closed") fail("peer " + state);
      else if (state === "disconnected") {
        grace = setTimeout(() => {
          if (peer.connectionState === "disconnected") fail("peer disconnected");
        }, DISCONNECTED_GRACE_MS);
      }
    };
  });
  const negotiated = (async () => {
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    let sdp;
    if (live) {
      const sdpOffer = await gatheredOffer(peer, signal);
      const context = await beforeLiveOffer();
      signal.throwIfAborted();
      if (!current()) throw new DOMException("The call ended", "AbortError");
      const answer = await askSession({ ...options, ...context, kind: "live", sdp: sdpOffer }, "sdp", signal);
      if (answer.kind !== "live" || !answer.call) throw plain("Invalid Live answer. Tap Retry.");
      sdp = answer.sdp;
    } else if (access.voiceRelay) {
      signal.throwIfAborted();
      // Collect the call ID even if this attempt ends so its owner can hang it up.
      const relayed = await askSession({ ...options, sdp: offer.sdp }, "sdp", AbortSignal.timeout(CONNECT_TIMEOUT_MS));
      onPaid?.(relayed);
      sdp = relayed.sdp;
    } else {
      const { value } = await session;
      const answer = await fetch(API.calls, {
        method: "POST",
        body: offer.sdp,
        headers: { Authorization: "Bearer " + value, "Content-Type": "application/sdp" },
        signal,
      });
      sdp = await answer.text();
      if (!answer.ok) throw plain("OpenAI didn't accept the voice connection. Tap Retry.");
    }
    if (current()) await peer.setRemoteDescription({ type: "answer", sdp });
  })();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Connecting timed out"), { name: "TimeoutError" })), CONNECT_TIMEOUT_MS);
  });
  try {
    await Promise.race([Promise.all([negotiated, opened]), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

soundPicker.addEventListener("change", () => void selectSoundOutput(soundPicker.value));
navigator.mediaDevices?.addEventListener("devicechange", refreshSoundOutputs);
