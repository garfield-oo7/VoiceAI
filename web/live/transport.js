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
const SINK_KEY = "sidekick.sinkId";

export const speaker = document.querySelector("#speaker");
export const audioUnlock = document.querySelector("#audio-unlock");
const soundOutput = document.querySelector("#sound-output");
const soundPicker = document.querySelector("#sound-picker");
const hasSoundPicker = typeof speaker.setSinkId === "function" && Boolean(navigator.mediaDevices);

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

soundPicker.addEventListener("change", () => void selectSoundOutput(soundPicker.value));
navigator.mediaDevices?.addEventListener("devicechange", refreshSoundOutputs);
