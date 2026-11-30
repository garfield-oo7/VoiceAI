import { uploadLibraryImage } from "../library.js";
import { API, CHAT_TURNS, stopTracks } from "../shared.js";
import { camera, captureFrame, flashShutter } from "../camera.js";
import { allowInterrupt, selectedLanguage, selectedPace, selectedTalkMode, selectedTier, selectedVoice, TIERS } from "../settings.js";
import { openConversation, recordTurn } from "../store.js";
import { addTranscript, clearAnswerChips, renderHistory } from "../ui.js";
import { finishSpeech, followSpeech, listenSpeech, renderSpeech, speechFor, SPEECH_MS_PER_TOKEN } from "./speech.js";
import { setCallActive, setStatus } from "./stage.js";
import { runTool } from "./tools.js";
import {
  audioUnlock, currentCall, EVENT, ITEM, playSpeaker, refreshSoundOutputs, send, sendConversationItem, setCurrentCall,
  setMicEnabled, speaker,
} from "./transport.js";

const MIC_RESUME_DELAY_MS = 400;
const FILLER_TRANSCRIPTS = new Set(["uh", "um", "hmm", "hm", "you", "thank you", "thanks"]);
// One-word answers to the book interview's confirm questions, in each supported language.
const SHORT_ANSWERS = new Set(["yes", "yeah", "yep", "no", "nope", "ok", "对", "是", "好", "不", "行", "ya", "tak", "ஆம்", "சரி"]);
/** How the voice interview's summary starts (the interview instructions ask for this phrase). */
const BOOK_SUMMARY = /here['’]?s what i['’]?ll make/i;
const VOICE_GREETING = 'Say one short greeting. In English, say "Hi! What would you like to talk about?"';

const status = document.querySelector("#status");
const callButton = document.querySelector("#call");

/** Chat's hand-off app.js registers at boot: files attached before the call opened go to it. */
const hooks = {};
export function connectCall({ shareWithCall }) {
  Object.assign(hooks, { shareWithCall });
}

function captureForChannel(call) {
  const dataChannelLimit = call.peer.sctp?.maxMessageSize || 65_536;
  return captureFrame(Math.min(dataChannelLimit, 131_072) - 512);
}

function sendCurrentFrame(call) {
  try {
    const imageUrl = captureForChannel(call);
    if (imageUrl && sendConversationItem(call, "user", [{ type: ITEM.image, image_url: imageUrl }])) {
      flashShutter();
      void uploadLibraryImage({ image: imageUrl, source: camera.source, kind: "look" });
    }
  } catch (error) {
    console.warn("Could not capture a frame for this voice turn.", error);
  }
}

/** In a book interview any real word can be an answer ("Mia", "6", "Dad"), so only fillers are dropped. */
export function isSpeechRequest(text, { interview = false } = {}) {
  const words = text?.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const said = words.join(" ");
  if (!said || FILLER_TRANSCRIPTS.has(said)) return false;
  if (interview || SHORT_ANSWERS.has(said) || words.length >= 2 || /^\p{N}+$/u.test(said)) return true;
  const word = [...(words[0] ?? "")];
  return word.length >= (/\p{Script=Han}/u.test(word[0]) ? 2 : 4);
}

/** Give a live voice call the book interview as a system message, so it asks the questions out loud. */
export async function sendInterview(call) {
  const book = call.history.book;
  if (!book?.looked) return;
  try {
    const response = await fetch(`${API.interview}/${encodeURIComponent(book.id)}`, { signal: call.abort.signal });
    if (!response.ok) return;
    const { instructions } = await response.json();
    sendConversationItem(call, "system", [{ type: ITEM.text, text: instructions }]);
  } catch (error) {
    if (!call.abort.signal.aborted) console.warn("Could not send the book interview to the voice call.", error);
  }
}

export function dispatchPrompts(call) {
  if (currentCall !== call || !call.ready || call.responseId || call.waitingForResponse || call.toolStatus || call.hearingSpeech) return;
  if (call.toolFollowUp) {
    call.toolFollowUp = false;
    requestResponse(call);
    return;
  }
  const prompt = call.prompts.shift();
  if (!prompt) return;
  if (prompt.voiceTurn) {
    sendCurrentFrame(call);
  }
  requestResponse(call, prompt.greeting ? { instructions: VOICE_GREETING } : undefined);
}

function requestResponse(call, response) {
  call.waitingForResponse = send(call, { type: EVENT.createResponse, response });
  if (call.waitingForResponse) setStatus("Thinking…");
}

export function sendVoiceContext(call, { role, text }) {
  return sendConversationItem(call, role, [{ type: role === "user" ? ITEM.text : ITEM.assistantText, text }]);
}

async function finishResponse(call, response) {
  if (call.responseId === response.id) call.responseId = null;
  if (response.status === "failed" || response.status === "incomplete") {
    setStatus(response.status_details?.error?.message || "Sidekick's response was interrupted.", "error");
  }

  const tools = response.status === "completed"
    ? (response.output ?? []).filter((item) => item.type === ITEM.toolCall && item.status !== "incomplete")
    : [];
  if (tools.length) {
    call.toolStatus = tools.some(({ name }) => name === "lookup_current_info") ? "Checking the web…" : "Working on it…";
    setStatus(call.toolStatus);
    const outputs = await Promise.all(tools.map((item) => runTool(call, item)));
    if (currentCall !== call) return;
    call.toolStatus = null;
    tools.forEach((item, index) => send(call, {
      type: EVENT.createItem,
      item: {
        type: ITEM.toolOutput,
        call_id: item.call_id,
        output: JSON.stringify(outputs[index]),
      },
    }));
    if (!call.responseId && !call.waitingForResponse) requestResponse(call);
    return;
  }
}

async function handleEvent(call, event) {
  switch (event.type) {
    case EVENT.sessionCreated:
      break;
    case EVENT.speechStarted:
      if (call.micMuted) {
        call.mutedSpeechItems.add(event.item_id);
        break;
      }
      call.hearingSpeech = true;
      setStatus("Listening…");
      break;
    case EVENT.speechStopped:
      if (call.mutedSpeechItems.has(event.item_id)) break;
      call.hearingSpeech = false;
      if (!call.playing) setStatus("Listening");
      break;
    case EVENT.userDone:
      if (call.mutedSpeechItems.delete(event.item_id) || !isSpeechRequest(event.transcript, { interview: Boolean(call.history.book?.looked) })) {
        dispatchPrompts(call);
        break;
      }
      clearAnswerChips();
      addTranscript("user", event.transcript, { lines: call.lines, id: event.item_id });
      recordTurn(call.history, "user", event.transcript);
      if (!call.pushToTalk) {
        call.prompts.push({ voiceTurn: true });
        dispatchPrompts(call);
      }
      break;
    case EVENT.userFailed:
      if (!call.mutedSpeechItems.delete(event.item_id)) dispatchPrompts(call);
      break;
    case EVENT.assistantDelta:
      addTranscript("assistant", event.delta, { lines: call.lines, id: event.item_id, append: true });
      speechFor(call, event.response_id).id = event.item_id;
      renderSpeech(call);
      break;
    case EVENT.assistantDone: {
      const sources = call.pendingSources;
      call.pendingSources = null;
      addTranscript("assistant", event.transcript, { lines: call.lines, id: event.item_id, sources });
      recordTurn(call.history, "assistant", event.transcript, { sources });
      call.spoken += 1;
      if (BOOK_SUMMARY.test(event.transcript)) call.summarized = true;
      renderSpeech(call);
      break;
    }
    case EVENT.playbackStarted: {
      call.playing = true;
      if (!call.allowInterrupt && !call.pushToTalk) {
        clearTimeout(call.micResumeTimer);
        call.micMuted = true;
        setMicEnabled(call, false);
      }
      status.dataset.speaking = "true";
      setStatus("Sidekick is speaking…");
      const speech = speechFor(call, event.response_id);
      speech.startedAt = performance.now();
      followSpeech(call, speech);
      void listenSpeech(call, speech);
      break;
    }
    case EVENT.playbackStopped:
    case EVENT.playbackCleared:
      call.playing = false;
      if (call.micMuted) {
        clearTimeout(call.micResumeTimer);
        call.micResumeTimer = setTimeout(() => {
          call.micMuted = false;
          setMicEnabled(call, true);
        }, MIC_RESUME_DELAY_MS);
      }
      status.dataset.speaking = "false";
      if (status.dataset.state === "live" && !call.hearingSpeech) setStatus(call.toolStatus || (call.pushToTalk ? "Hold to talk" : "Listening"));
      if (call.speech?.response === event.response_id) {
        if (event.type === EVENT.playbackStopped) finishSpeech(call, true);
        else if (call.speech.startedAt !== null) {
          call.speech.cutMs = performance.now() - call.speech.startedAt;
          renderSpeech(call);
        }
      }
      break;
    case EVENT.responseCreated:
      call.waitingForResponse = false;
      call.responseId = event.response.id;
      break;
    case EVENT.truncated:
      if (call.speech?.id === event.item_id) {
        call.speech.cutMs = event.audio_end_ms;
        renderSpeech(call);
      }
      break;
    case EVENT.responseDone:
      call.pendingSources = null;
      await finishResponse(call, event.response);
      dispatchPrompts(call);
      if (call.speech?.response === event.response.id) {
        call.speech.tokens = event.response.usage?.output_token_details?.audio_tokens ?? 0;
        // A reply cancelled before its audio started is never played, so it never gets a stop to clear its marks.
        if (call.speech.startedAt === null && event.response.status !== "completed") finishSpeech(call);
      }
      break;
    case EVENT.error:
      call.waitingForResponse = false;
      setStatus(event.error?.message || "OpenAI Realtime error", "error");
      console.error("Realtime error:", event.error);
      break;
    default:
      break;
  }
}

export function stopCall(message = "Stopped", state = "idle") {
  const call = currentCall;
  if (!call) return;
  setCurrentCall(null);
  call.abort.abort();
  finishSpeech(call);
  clearTimeout(call.connectionTimer);
  clearTimeout(call.micResumeTimer);
  call.channel?.close();
  call.peer?.close();
  stopTracks(call.mic);
  speaker.pause();
  speaker.srcObject = null;
  audioUnlock.hidden = true;
  status.dataset.speaking = "false";
  setCallActive(false);
  renderHistory();
  setStatus(message, state);
}

export async function startCall() {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    setStatus("Open Sidekick over HTTPS in a browser with microphone access.", "error");
    return;
  }

  const pushToTalk = selectedTalkMode() === "pushToTalk";
  const sessionOptions = {
    voice: selectedVoice(),
    model: TIERS[selectedTier()],
    language: selectedLanguage(),
    speed: Number(selectedPace()),
    mic: matchMedia("(pointer: coarse)").matches ? "near" : "far",
    pushToTalk,
    allowInterrupt: allowInterrupt.checked,
  };
  const call = {
    abort: new AbortController(),
    pushToTalk,
    allowInterrupt: sessionOptions.allowInterrupt,
    mutedSpeechItems: new Set(),
    lines: new Map(),
    speech: null,
    pace: { msPerWeight: 48 / sessionOptions.speed, msPerToken: SPEECH_MS_PER_TOKEN / sessionOptions.speed },
    prompts: [],
    spoken: 0,
    summarized: false,
    refusedAt: Infinity,
    history: openConversation(),
  };
  setCurrentCall(call);
  renderHistory();
  setCallActive(true);
  setStatus("Connecting…", "connecting");
  playSpeaker(call);

  try {
    const micRequest = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const mic = await micRequest;
    if (currentCall !== call) {
      stopTracks(mic);
      return;
    }
    call.mic = mic;
    void refreshSoundOutputs();
    call.connectionTimer = setTimeout(() => {
      if (currentCall === call) stopCall("Connection timed out. Tap Start to retry.", "error");
    }, 25_000);

    const { signal } = call.abort;
    const session = await fetch(API.session, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sessionOptions),
      signal,
    });
    const { value, error } = await session.json();
    if (!session.ok || !value) throw new Error(error || "Could not start the voice session.");
    if (currentCall !== call) return;

    const peer = new RTCPeerConnection();
    call.peer = peer;
    peer.ontrack = ({ streams, track }) => {
      if (currentCall !== call) return;
      speaker.srcObject = streams[0] || new MediaStream([track]);
      playSpeaker(call);
    };
    peer.onconnectionstatechange = () => {
      if (currentCall !== call) return;
      if (peer.connectionState === "failed" || peer.connectionState === "closed") {
        stopCall("Voice connection lost. Tap Start to reconnect.", "error");
      }
    };
    for (const track of mic.getAudioTracks()) {
      track.enabled = !pushToTalk;
      peer.addTrack(track, mic);
    }

    const channel = peer.createDataChannel(API.channel);
    call.channel = channel;
    channel.onopen = () => {
      if (currentCall !== call) return;
      clearTimeout(call.connectionTimer);
      setStatus(pushToTalk ? "Hold to talk" : "Listening");
      call.ready = true;
      for (const turn of call.history.turns.slice(-CHAT_TURNS)) sendVoiceContext(call, turn);
      void sendInterview(call);
      if (!call.history.turns.length) call.prompts.push({ greeting: true });
      dispatchPrompts(call);
      hooks.shareWithCall(call.history);
    };
    channel.onclose = () => {
      if (currentCall === call) stopCall("Voice connection closed. Tap Start to reconnect.", "error");
    };
    channel.onerror = () => {
      if (currentCall === call) stopCall("Voice connection failed. Tap Start to reconnect.", "error");
    };
    channel.onmessage = async ({ data }) => {
      if (currentCall !== call) return;
      try {
        await handleEvent(call, JSON.parse(data));
      } catch (error) {
        if (currentCall === call) setStatus("Could not handle a voice event. " + error.message, "error");
        console.error("Could not handle a Realtime event.", error);
      }
    };

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const answer = await fetch(API.calls, {
      method: "POST",
      body: offer.sdp,
      headers: {
        Authorization: "Bearer " + value,
        "Content-Type": "application/sdp",
      },
      signal,
    });
    const sdp = await answer.text();
    if (!answer.ok) throw new Error("OpenAI rejected the voice connection (" + answer.status + ").");
    if (currentCall === call) await peer.setRemoteDescription({ type: "answer", sdp });
  } catch (error) {
    if (currentCall === call) stopCall(error.message, "error");
  }
}

export function beginTalking() {
  const call = currentCall;
  if (!call?.pushToTalk || !call.ready || call.hearingSpeech || call.waitingForResponse || call.toolStatus) return false;
  if (!send(call, { type: EVENT.clearInput })) return false;
  if (call.responseId) send(call, { type: EVENT.cancelResponse, response_id: call.responseId });
  if (call.playing) send(call, { type: EVENT.clearPlayback });
  call.hearingSpeech = true;
  call.talkStarted = performance.now();
  setMicEnabled(call, true);
  callButton.classList.add("recording");
  setStatus("Listening…");
  return true;
}

export function endTalking(commit) {
  const call = currentCall;
  if (!call?.pushToTalk || !call.hearingSpeech) return;
  call.hearingSpeech = false;
  setMicEnabled(call, false);
  callButton.classList.remove("recording");

  if (!commit || performance.now() - call.talkStarted < 200) {
    send(call, { type: EVENT.clearInput });
    setStatus("Hold to talk");
    dispatchPrompts(call);
    return;
  }
  if (!send(call, { type: EVENT.commitInput })) return;
  sendCurrentFrame(call);
  requestResponse(call);
}
