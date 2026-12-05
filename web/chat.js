import { api } from "./auth.js";
import { API, CHAT_TURNS, demo, LIBRARY_JPEG_LENGTH } from "./shared.js";
import { camera, captureFrame, flashShutter } from "./camera.js";
import { selectedLanguage } from "./settings.js";
import { addMemory, chatMemory, openConversation, recordTurn, saveHistory } from "./store.js";
import { addFrameThumb, addTranscript, clearAnswerChips } from "./ui.js";
import { queueTurn, sendInterview, sendTyped, sendVoiceContext, stirCall } from "./live/call.js";
import { currentCall } from "./live/transport.js";

const LOOK_MESSAGE_LENGTH = 2000;
const UPLOAD_TYPES = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heif",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/x-m4v",
  txt: "text/plain", md: "text/markdown", pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
const ATTACHMENT_NAMES = { photo: ["photo", "photos"], video: ["video", "videos"], story: ["story file", "story files"] };

const composer = document.querySelector("#composer");
const message = document.querySelector("#message");
const sendButton = document.querySelector("#send");
const attachButton = document.querySelector("#attach");
const attachInput = document.querySelector("#attach-input");
const attachmentList = document.querySelector("#attachments");
const textStatus = document.querySelector("#text-status");

export let textRequest = null;
/** Files in the composer, each uploading to the conversation's draft book. */
export let attachments = [];
const bookRequests = new WeakMap();

/** Abandon the typed turn in flight, if any. */
export function cancelText() {
  textRequest?.abort();
  textRequest = null;
}

function uploadType(file) {
  const types = Object.values(UPLOAD_TYPES);
  return types.includes(file.type) ? file.type : UPLOAD_TYPES[file.name.split(".").pop().toLowerCase()] ?? "";
}

function draftBookId(conversation) {
  if (conversation.book) return Promise.resolve(conversation.book.id);
  if (!bookRequests.has(conversation)) {
    bookRequests.set(conversation, (async () => {
      const response = await api(API.books, { method: "POST" });
      const result = await response.json();
      if (!response.ok || !result.id) throw new Error(result.error || "Could not start a book.");
      conversation.book = { id: result.id, looked: false, needsLook: false };
      return result.id;
    })().finally(() => bookRequests.delete(conversation)));
  }
  return bookRequests.get(conversation);
}

function addFiles(files) {
  const conversation = openConversation();
  for (const file of files) {
    const mime = uploadType(file);
    const item = {
      file, mime, progress: 0, state: "uploading", error: "", asset: null, xhr: null,
      preview: /^image\/(jpeg|png|webp)$/.test(mime) ? URL.createObjectURL(file) : "",
    };
    attachments.push(item);
    item.done = mime ? uploadAttachment(conversation, item) : Promise.resolve(failAttachment(item, "Attach a photo, video, .txt, .pdf or .docx file."));
  }
  renderAttachments();
}

function failAttachment(item, error) {
  Object.assign(item, { state: "failed", error });
  attachmentChip(item);
  updateSendButton();
}

async function uploadAttachment(conversation, item) {
  try {
    const bookId = await draftBookId(conversation);
    if (!attachments.includes(item)) return;
    item.asset = await sendFile(bookId, item);
    Object.assign(item, { bookId, book: conversation.book });
    // Removed once its bytes were sent: the upload ran on so its asset can be deleted now that its id is known.
    if (!attachments.includes(item)) {
      await deleteUpload(item).catch((error) => console.warn("Could not delete a removed upload.", error));
      return;
    }
    item.state = "done";
    attachmentChip(item);
    updateSendButton();
    shareWithCall(conversation);
  } catch (error) {
    if (error.name !== "AbortError") failAttachment(item, error.message);
  }
}

/** In a live call, files attached with nothing typed go to the call as soon as they finish uploading, so voice can ask about them. */
export function shareWithCall(conversation) {
  const call = currentCall;
  if (call?.link !== "live" || call.conversation !== conversation || textRequest || message.value.trim()) return;
  if (attachments.some(({ state }) => state === "uploading") || !attachments.some(({ state }) => state === "done")) return;
  void sendText("");
}

function sendFile(bookId, item) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const failed = () => reject(new Error(xhr.response?.error || `Could not upload ${item.file.name}.`));
    item.xhr = xhr;
    xhr.open("POST", `${API.books}/${encodeURIComponent(bookId)}/assets`);
    xhr.responseType = "json";
    xhr.setRequestHeader("Content-Type", item.mime);
    xhr.setRequestHeader("X-File-Name", encodeURIComponent(item.file.name));
    // The server reads the photo's own Exif date and place; the file date is only a fallback.
    if (item.file.lastModified) xhr.setRequestHeader("X-Taken-At", new Date(item.file.lastModified).toISOString());
    xhr.upload.onprogress = ({ loaded, total }) => {
      item.progress = total ? loaded / total : 0;
      attachmentChip(item);
    };
    xhr.onload = () => (xhr.status === 201 && xhr.response?.asset ? resolve(xhr.response.asset) : failed());
    xhr.onerror = failed;
    xhr.onabort = () => reject(new DOMException("Upload cancelled.", "AbortError"));
    xhr.send(item.file);
  });
}

/** The composer chip for one attachment, built once and updated in place so focus survives progress events. */
function attachmentChip(item) {
  if (!item.el) {
    const chip = document.createElement("li");
    chip.className = "attachment";
    const thumb = document.createElement(item.preview ? "img" : "span");
    thumb.className = "attachment-thumb";
    if (item.preview) {
      thumb.src = item.preview;
      thumb.alt = "";
    } else {
      thumb.textContent = !item.mime ? "File" : item.mime.startsWith("video/") ? "Video" : item.mime.startsWith("image/") ? "Photo" : "Story";
    }
    const label = document.createElement("span");
    label.className = "attachment-label";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = item.file.name;
    const note = document.createElement("span");
    note.className = "attachment-note";
    const bar = document.createElement("progress");
    bar.max = 1;
    bar.setAttribute("aria-label", "Uploading " + item.file.name);
    label.append(name, note, bar);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.setAttribute("aria-label", "Remove " + item.file.name);
    remove.textContent = "×";
    remove.addEventListener("click", () => removeAttachment(item));
    chip.append(thumb, label, remove);
    item.el = chip;
  }
  const [, label, remove] = item.el.children;
  const [, note, bar] = label.children;
  item.el.dataset.state = item.state;
  bar.hidden = item.state !== "uploading";
  bar.value = item.progress;
  note.textContent = item.error || (item.state === "done" ? "Ready" : item.state === "removing" ? "Removing…" : item.progress >= 1 ? "Reading…" : "");
  remove.hidden = item.state === "removing";
  return item.el;
}

function renderAttachments() {
  attachmentList.replaceChildren(...attachments.map(attachmentChip));
  attachmentList.hidden = !attachments.length;
  updateSendButton();
}

export function dropAttachments(items) {
  for (const item of items) {
    // Cancelling after the last byte left races the server's reply, so a sent upload finishes and is deleted instead.
    if (item.progress < 1) item.xhr?.abort();
    if (item.preview) URL.revokeObjectURL(item.preview);
  }
  attachments = attachments.filter((item) => !items.includes(item));
  renderAttachments();
}

/** Take a chip out of the composer. An uploaded file is also deleted from the draft book, so the look and interview never see it. */
async function removeAttachment(item) {
  message.focus();
  if (item.state !== "done") {
    dropAttachments([item]);
    return;
  }
  // "removing" keeps a send that is waiting on uploads from sharing this file.
  Object.assign(item, { state: "removing", error: "" });
  attachmentChip(item);
  try {
    await deleteUpload(item);
    dropAttachments([item]);
  } catch (error) {
    Object.assign(item, { state: "done", error: error.message });
    attachmentChip(item);
  }
}

async function deleteUpload(item) {
  const response = await api(`${API.books}/${encodeURIComponent(item.bookId)}/assets/${encodeURIComponent(item.asset.id)}`, { method: "DELETE" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok && response.status !== 404) throw new Error(result.error || "Could not remove this file.");
  // The server drops a quick look that saw this file; look again on the next send if anything is left.
  if (response.ok && !result.look && item.book?.looked) {
    Object.assign(item.book, { looked: false, needsLook: result.assets > 0 });
    saveHistory();
  }
}

function describeAttachments(shared) {
  const counts = {};
  for (const { type } of shared) counts[type] = (counts[type] ?? 0) + 1;
  return "Attached " + Object.entries(counts).map(([type, count]) => `${count} ${ATTACHMENT_NAMES[type][count === 1 ? 0 : 1]}`).join(" and ") + ".";
}

/** Wait for the composer's uploads, take them out of the composer, and return the uploaded ones as turn attachments. */
async function finishUploads(items) {
  const waiting = () => items.filter(({ state }) => state === "uploading").length;
  if (waiting()) setTextStatus(`Uploading ${waiting()} of ${items.length}…`, "connecting");
  await Promise.all(items.map(({ done }) => done));
  const uploaded = items.filter(({ state }) => state === "done");
  dropAttachments(uploaded);
  return uploaded.map(({ bookId, asset }) => ({ bookId, type: asset.type, name: asset.name, frame: asset.frames?.[0] ?? null }));
}

async function lookAtUploads(book, text, signal) {
  const response = await api(`${API.books}/${encodeURIComponent(book.id)}/look`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: text ? text.slice(0, LOOK_MESSAGE_LENGTH) : undefined }),
    signal,
  });
  const result = await response.json();
  if (!response.ok || !result.look) throw new Error(result.error || "Could not look at what you shared. Try again.");
  Object.assign(book, { looked: true, needsLook: false });
  saveHistory();
}

export function setTextStatus(text = "", state = "idle") {
  textStatus.textContent = text;
  textStatus.dataset.state = state;
}

let pinnedComposer = null;

export function updateSendButton() {
  sendButton.disabled = demo || Boolean(textRequest) ||
    (!message.value.trim() && !attachments.some(({ state }) => state !== "failed"));
  if (pinnedComposer) {
    if (pinnedComposer.input.value !== message.value) pinnedComposer.input.value = message.value;
    pinnedComposer.send.disabled = sendButton.disabled;
  }
}

/** The call this conversation's typed turns go to: a live one, or one reconnecting (they wait for it, then are spoken). */
function callFor(conversation) {
  const call = currentCall;
  return call && (call.link === "live" || call.link === "reconnecting") && call.conversation === conversation ? call : null;
}

export async function sendText(text) {
  const files = attachments.filter(({ state }) => state !== "failed");
  const conversation = openConversation();
  let photo;
  try {
    // A call takes its own frame when the text goes in; this one is for a typed reply.
    photo = files.length || callFor(conversation) ? null : captureFrame(LIBRARY_JPEG_LENGTH);
  } catch (error) {
    setTextStatus(error.message, "error");
    return;
  }
  const source = camera?.source;
  let pendingPhotoRow;
  const request = new AbortController();
  textRequest = request;
  message.value = "";
  updateSendButton();
  if (document.activeElement === sendButton) message.focus();
  clearAnswerChips();

  try {
    const shared = files.length ? await finishUploads(files) : [];
    if (textRequest !== request) return;
    if (!text && !shared.length) {
      setTextStatus("Those files could not be uploaded.", "error");
      return;
    }
    const userText = text || describeAttachments(shared);
    const row = addTranscript("user", userText, { attachments: shared, follow: true });
    const turn = recordTurn(conversation, "user", userText, { attachments: shared, generated: !text });
    const call = callFor(conversation);
    const book = conversation.book;
    if (book && shared.length) book.needsLook = true;
    // In a live call Sidekick answers out loud; files still to look at get the spoken interview instead.
    if (call && !book?.needsLook) {
      sendTyped(call, turn, row);
      setTextStatus();
      return;
    }
    if (call) sendVoiceContext(call, turn);
    if (book?.needsLook) {
      setTextStatus("Looking at what you shared…", "connecting");
      try {
        await lookAtUploads(book, text, request.signal);
      } catch (error) {
        if (request.signal.aborted) throw error;
        // A file the look can't read would fail every later send, and its chip is already gone, so start the draft over.
        console.warn("Could not look at the uploads.", error);
        conversation.book = null;
        saveHistory();
        if (textRequest !== request) return;
        setTextStatus("I couldn't read those files. Attach them again to make a book.", "error");
        return;
      }
      if (textRequest !== request) return;
      const live = callFor(conversation);
      if (live) {
        await sendInterview(live);
        queueTurn(live, "share");
        setTextStatus();
        return;
      }
    }

    setTextStatus("Sidekick is thinking…", "connecting");
    const eligible = chatMemory?.replay(conversation.turns, conversation.id) ?? conversation.turns;
    const replay = eligible.slice(-CHAT_TURNS);
    request.memorySources = new Set();
    chatMemory?.trackReplay(replay, request.memorySources);
    const turns = replay.map(({ role, text, confirm }) => ({ role, text: text.slice(0, 4000), confirm }));
    if (photo) pendingPhotoRow = row;
    const response = await api(API.chat, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        turns, image: photo ?? undefined, language: selectedLanguage(),
        memory: chatMemory?.context(conversation.id, text, request.memorySources),
        book: conversation.book?.looked ? { id: conversation.book.id } : undefined,
      }),
      signal: request.signal,
    });
    const result = await response.json();
    if (!response.ok || !result.text) throw new Error(result.error || "Sidekick could not reply. Try again.");
    if (textRequest !== request) return;
    if (photo) {
      flashShutter();
      addFrameThumb(row, photo, source);
      pendingPhotoRow = null;
    }
    if (result.memory && photo) void addMemory({ ...result.memory, image: photo }, source);
    if (result.book && conversation.book?.id === result.book.id) conversation.book = null;
    addTranscript("assistant", result.text, result);
    const reply = recordTurn(conversation, "assistant", result.text, { ...result, memorySources: request.memorySources });
    if (currentCall?.link === "live") sendVoiceContext(currentCall, reply);
    setTextStatus();
  } catch (error) {
    if (textRequest === request) {
      if (pendingPhotoRow) addFrameThumb(pendingPhotoRow, null, source, "unavailable");
      setTextStatus(error.message, "error");
    }
  } finally {
    if (textRequest === request) {
      textRequest = null;
      updateSendButton();
    }
  }
}

message.addEventListener("input", updateSendButton);
message.addEventListener("input", stirCall);
function sendOnEnter(event) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (matchMedia("(pointer: coarse)").matches) return;
  event.preventDefault();
  if (!sendButton.disabled) event.currentTarget.form.requestSubmit();
}
message.addEventListener("keydown", sendOnEnter);

/** Both windows edit the same draft. Only actual edits reset the call's standby timer. */
export function attachPinnedComposer(form, signal) {
  const input = form.querySelector("textarea");
  input.maxLength = message.maxLength;
  pinnedComposer = { input, send: form.querySelector("button") };
  updateSendButton();
  input.addEventListener("input", () => {
    message.value = input.value;
    updateSendButton();
    stirCall();
  }, { signal });
  input.addEventListener("keydown", sendOnEnter, { signal });
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!sendButton.disabled) composer.requestSubmit();
  }, { signal });
  signal.addEventListener("abort", () => { pinnedComposer = null; }, { once: true });
}
composer.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!sendButton.disabled) void sendText(message.value.trim());
});
attachButton.addEventListener("click", () => attachInput.click());
attachInput.addEventListener("change", () => {
  addFiles([...attachInput.files]);
  attachInput.value = "";
  message.focus();
});
/** Files can be attached: not in the demo, nor where the host leaves attachments out (app.js sets data-hide). */
const canAttach = () => !demo && !document.documentElement.dataset.hide?.split(" ").includes("attach");
composer.addEventListener("dragover", (event) => {
  if (canAttach() && event.dataTransfer?.types.includes("Files")) event.preventDefault();
});
composer.addEventListener("drop", (event) => {
  if (!canAttach() || !event.dataTransfer?.files.length) return;
  event.preventDefault();
  addFiles([...event.dataTransfer.files]);
});
