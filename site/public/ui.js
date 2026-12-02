import { canShareScreen } from "./camera.js";
import { api } from "./auth.js";
import { uploadLibraryImage } from "./library.js";
import { API, BRAND } from "./shared.js";
import { activeConversation, continueConversation, markShared, memories, removeSession, sessions } from "./store.js";
import { currentCall } from "./live/transport.js";

const BOOK_POLL_MS = 2_500;
const JUST_MAKE_IT = "Just make it";
const BOOK_STAGES = {
  research: "Looking things up", planning: "Writing the pages", illustrating: "Drawing the pictures",
  narrating: "Recording the narration", sound: "Adding sound",
};

const chat = document.querySelector("#chat");
const settingsPanel = document.querySelector("#settings");
const settingsMenu = document.querySelector("#settings-menu");
const library = document.querySelector("#library");
const cameraScreen = document.querySelector("#camera-screen");
const pastChat = document.querySelector("#past-chat");
const pastChatMenu = document.querySelector("#past-chat-menu");
const pastChatTitle = document.querySelector("#past-chat-title");
const pastChatDate = document.querySelector("#past-chat-date");
const pastChatTurns = document.querySelector("#past-chat-turns");
const pastChatEmpty = document.querySelector("#past-chat-empty");
const backToChat = document.querySelector("#back-to-chat");
const pastChatDelete = document.querySelector("#past-chat-delete");
const pastChatContinue = document.querySelector("#past-chat-continue");
const transcript = document.querySelector("#transcript");
const transcriptPanel = document.querySelector("#transcript-panel");
const announcer = document.querySelector("#announcer");
const welcome = document.querySelector("#welcome");
const stage = document.querySelector(".stage");
const callSharing = document.querySelector("#call-sharing");
const screenshotStatus = document.querySelector("#screenshot-status");
const sidebar = document.querySelector("#sidebar");
const openSidebar = document.querySelector("#open-sidebar");
const closeSidebar = document.querySelector("#close-sidebar");
const libraryMenu = document.querySelector("#library-menu");
const backdrop = document.querySelector("#backdrop");
const historyList = document.querySelector("#history");
const historyEmpty = document.querySelector("#history-empty");
const scrapbook = document.querySelector("#memories");
const scrapbookEmpty = document.querySelector("#scrapbook-empty");

const bookVisibility = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) target.dataset.visible = String(isIntersecting);
});

/** Actions app.js registers at boot: an answer chip sends text, and deleting the open conversation resets it. */
const hooks = {};
export function connectUi({ answer, resetConversation }) {
  Object.assign(hooks, { answer, resetConversation });
}

const transcriptToggle = document.querySelector("#transcript-toggle");
transcriptToggle.addEventListener("click", () => {
  const expanded = !stage.hasAttribute("data-transcript");
  stage.toggleAttribute("data-transcript", expanded);
  transcriptToggle.setAttribute("aria-expanded", String(expanded));
  transcriptToggle.textContent = expanded ? "Latest caption" : "Transcript";
  followLatest = true;
  latest.hidden = true;
  scrollToLatest();
});

const latest = document.querySelector("#latest");
let followLatest = true;
let lastScrollTop = 0;
function scrollToLatest() {
  transcriptPanel.scrollTop = transcriptPanel.scrollHeight;
  lastScrollTop = transcriptPanel.scrollTop;
}
latest.addEventListener("click", () => {
  followLatest = true;
  latest.hidden = true;
  scrollToLatest();
  transcriptPanel.focus({ preventScroll: true });
});
transcriptPanel.addEventListener("scroll", () => {
  if (transcriptPanel.clientHeight) {
    const top = transcriptPanel.scrollTop;
    const nearEnd = transcriptPanel.scrollHeight - top - transcriptPanel.clientHeight < 32;
    if (nearEnd) followLatest = true;
    else if (top < lastScrollTop) followLatest = false;
    lastScrollTop = top;
    latest.hidden = followLatest;
  }
});
if (typeof ResizeObserver === "function") {
  const resize = new ResizeObserver(() => {
    if (followLatest && transcriptPanel.clientHeight) scrollToLatest();
  });
  resize.observe(transcript);
  resize.observe(transcriptPanel);
}

export function renderTranscriptState() {
  transcriptPanel.hidden = !transcript.childElementCount;
  welcome.hidden = !transcriptPanel.hidden;
  renderLastImage();
  transcriptToggle.hidden = transcriptPanel.hidden;
  if (transcriptPanel.hidden) {
    stage.removeAttribute("data-transcript");
    transcriptToggle.setAttribute("aria-expanded", "false");
    transcriptToggle.textContent = "Transcript";
    followLatest = true;
  }
  latest.hidden = followLatest;
}

function transcriptRow(role) {
  const row = document.createElement("li");
  row.dataset.role = role;
  const name = document.createElement("strong");
  name.className = "speaker-label";
  name.textContent = role === "user" ? "You" : BRAND;
  const line = document.createElement("p");
  row.append(name, line);
  return { row, line };
}

/** A recorded turn as a row, with its attachments, sources and book card. */
function recordedRow(turn) {
  const { row, line } = transcriptRow(turn.role);
  line.textContent = turn.text;
  row.append(...turnDetails(turn));
  return row;
}

/** Show a conversation's recorded turns in the chat, as after a reload or Continue. */
export function showConversation(session) {
  followLatest = true;
  transcript.replaceChildren(...(session?.turns ?? []).map(recordedRow));
  renderTranscriptState();
  scrollToLatest();
}

function sourceList(sources) {
  const items = (Array.isArray(sources) ? sources : []).flatMap((source) => {
    let url;
    try {
      url = new URL(source?.url);
    } catch {
      return [];
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return [];
    const link = document.createElement("a");
    link.href = url.href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = typeof source.title === "string" && source.title.trim() ? source.title.trim() : url.hostname;
    const item = document.createElement("li");
    item.append(link);
    return [item];
  });
  if (!items.length) return null;
  const list = document.createElement("ul");
  list.className = "sources";
  list.setAttribute("aria-label", "Sources");
  list.append(...items);
  return list;
}

/** `partial` marks a user row still being spoken (live caption deltas); a later call without it finalises the row. */
export function addTranscript(role, text, { lines, id, append = false, partial = false, ...details } = {}) {
  let line = lines?.get(id);
  if (typeof text !== "string" || (!text.trim() && !(line && append))) return;
  if (!line) {
    const entry = transcriptRow(role);
    line = entry.line;
    transcript.append(entry.row);
    lines?.set(id, line);
  }
  line.textContent = append ? line.textContent + text : text;
  line.parentElement.toggleAttribute("data-live", partial);
  // The log is not a live region (streamed words would be read in fragments): each finished line is announced once.
  if (!append && !partial) announcer.textContent = `${role === "user" ? "You" : BRAND}: ${text}`;
  line.after(...turnDetails(details, { live: true }));
  renderTranscriptState();
  if (followLatest) scrollToLatest();
  return line.parentElement;
}

const lastImage = document.querySelector("#last-image");
function lastSentImage() {
  if (currentCall?.questionVisual?.image) return currentCall.questionVisual.image;
  const images = transcript.querySelectorAll(".inspect-frame img");
  return images[images.length - 1]?.src;
}
export function renderLastImage() {
  lastImage.hidden = !lastSentImage();
  const label = currentCall?.questionVisual?.kind === "reused" ? "Last image · unchanged" : "Last sent image";
  if (lastImage.textContent !== label) lastImage.textContent = label;
}
function inspectImage(image) {
  const dialog = document.querySelector("#frame-viewer");
  dialog.querySelector("img").src = image;
  dialog.showModal();
}
lastImage.addEventListener("click", () => {
  const image = lastSentImage();
  if (image) inspectImage(image);
});

/** Show the image used for this turn. Share to Library publishes these same JPEG bytes. */
export function addFrameThumb(row, image, source, kind = "sent") {
  if (!row || row.querySelector(".turn-frame")) return;
  const frame = document.createElement("div");
  frame.className = "turn-frame";
  const caption = document.createElement("small");
  caption.textContent = kind === "unavailable" ? "No picture for this question" : kind === "reused" ? "Screen unchanged · same image" :
    kind === "screenshot" ? "Screenshot sent with this question" : source === "screen" ? "Screen image sent with this question" : "Camera image sent with this question";
  if (!image) {
    frame.append(caption);
    row.append(frame);
    return;
  }
  const thumb = document.createElement("img");
  thumb.src = image;
  thumb.alt = "What Sidekick saw";
  const inspect = document.createElement("button");
  inspect.type = "button";
  inspect.className = "inspect-frame";
  inspect.setAttribute("aria-label", "Enlarge image for this question");
  inspect.append(thumb);
  inspect.addEventListener("click", () => inspectImage(image));
  frame.append(inspect, caption, shareButton(() => ({ image, source, kind: "look", prompt: row.querySelector("p")?.textContent.slice(0, 500) })));
  row.append(frame);
  renderLastImage();
}

/** A Share to Library button; `entry()` gives the Library upload when it is pressed. */
function shareButton(entry, { shared = false, onShared } = {}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "share-library";
  button.textContent = shared ? "Shared" : "Share to Library";
  button.disabled = shared;
  button.addEventListener("click", async () => {
    button.disabled = true;
    button.textContent = "Sharing…";
    const ok = await uploadLibraryImage(entry());
    button.textContent = ok ? "Shared" : "Couldn't share. Retry";
    button.disabled = ok;
    if (ok) onShared?.();
  });
  return button;
}

/** Remove a user row that never became a request ("um", a cough). A finished row stays. */
export function removeLiveRow(lines, id) {
  const row = lines.get(id)?.parentElement;
  if (!row?.hasAttribute("data-live")) return;
  row.remove();
  lines.delete(id);
  renderTranscriptState();
}

const smallConsole = matchMedia("(max-width: 640px), (max-height: 530px)");
const moreTools = document.querySelector("#more-tools");
const sourceTools = document.querySelector("#source-tools");
function fitSourceTools() {
  const compact = Boolean(currentCall && smallConsole.matches && "showPopover" in sourceTools);
  if (compact === sourceTools.hasAttribute("popover")) return;
  sourceTools.toggleAttribute("popover", compact);
  moreTools.hidden = !compact;
}
smallConsole.addEventListener("change", fitSourceTools);
sourceTools.addEventListener("click", event => {
  if (sourceTools.hasAttribute("popover") && event.target.closest("button, input")) sourceTools.hidePopover();
});

let captionRow;
export function renderCallView() {
  const row = currentCall?.lines.get(currentCall.turn?.captionItemId)?.parentElement;
  if (captionRow !== row) {
    captionRow?.removeAttribute("data-response-caption");
    row?.setAttribute("data-response-caption", "");
    captionRow = row;
  }
  const live = Boolean(currentCall);
  if (stage.hasAttribute("data-in-call") !== live) {
    stage.toggleAttribute("data-in-call", live);
    fitSourceTools();
  }
  callSharing.hidden = !live && canShareScreen;
  const screenshotMessage = currentCall?.screenshotMessage || "";
  if (screenshotStatus.textContent !== screenshotMessage) screenshotStatus.textContent = screenshotMessage;
}

/** What a turn shows under its text: attachments, sources, a book card, and (live only) answer chips. */
function turnDetails({ attachments: shared, sources, book, options, confirm, interview }, { live = false } = {}) {
  const nodes = [];
  if (shared?.length) nodes.push(attachmentTiles(shared));
  const list = sourceList(sources);
  if (list) nodes.push(list);
  if (book?.id) nodes.push(bookCard(book.id));
  if (live && (options?.length || interview)) nodes.push(answerChips(options, confirm));
  return nodes;
}

function attachmentTiles(shared) {
  const list = document.createElement("ul");
  list.className = "turn-attachments";
  list.setAttribute("aria-label", "Attachments");
  list.append(...shared.map(({ bookId, name, frame }) => {
    const item = document.createElement("li");
    if (frame) {
      const thumb = document.createElement("img");
      thumb.src = `${API.books}/${encodeURIComponent(bookId)}/assets/${encodeURIComponent(frame)}-sm.jpg`;
      thumb.alt = name;
      thumb.loading = "lazy";
      thumb.addEventListener("error", () => {
        item.className = "file-tile";
        item.textContent = name;
      }, { once: true });
      item.append(thumb);
    } else {
      item.className = "file-tile";
      item.textContent = name;
    }
    return item;
  }));
  return list;
}

function answerChips(options = [], confirm = false) {
  const answers = confirm
    ? (options.length ? options : ["Make it"])
    : [...options.filter((option) => option.toLowerCase().replace(/[.!]+$/, "") !== JUST_MAKE_IT.toLowerCase()), JUST_MAKE_IT];
  const group = document.createElement("div");
  group.className = "answer-chips";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Quick answers");
  group.append(...answers.map((answer, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = answer;
    if (confirm ? index === 0 : answer === JUST_MAKE_IT) button.className = "make-it";
    button.addEventListener("click", () => {
      hooks.answer(answer);
    });
    return button;
  }));
  return group;
}

export function clearAnswerChips() {
  transcript.querySelectorAll(".answer-chips").forEach((group) => group.remove());
}

function bookCard(id) {
  const card = document.createElement("article");
  card.className = "book-card";
  card.dataset.status = "making";
  const cover = document.createElement("img");
  cover.className = "book-cover";
  cover.alt = "";
  cover.hidden = true;
  const info = document.createElement("div");
  info.className = "book-info";
  const title = document.createElement("h3");
  title.textContent = "Your book";
  const stage = document.createElement("p");
  stage.className = "book-stage";
  stage.setAttribute("aria-live", "polite");
  stage.textContent = "Getting started…";
  const bar = document.createElement("progress");
  bar.className = "book-progress";
  bar.max = 1;
  bar.value = 0;
  bar.setAttribute("aria-label", "Book progress");
  const open = document.createElement("a");
  open.className = "book-open";
  open.href = "book/?id=" + encodeURIComponent(id);
  open.target = "_blank";
  open.rel = "noopener";
  open.textContent = "Open book";
  info.append(title, stage, bar, open);
  card.append(cover, info);
  void watchBook(card, id);
  return card;
}

function bookCover(id, job) {
  const page = job.book?.pages?.[0];
  const photo = page?.photos?.[0]?.assetId ?? job.assets?.find(({ frames }) => frames?.length)?.frames[0];
  if (page?.illustration?.url) return page.illustration.url;
  return photo ? `${API.books}/${encodeURIComponent(id)}/assets/${encodeURIComponent(photo)}-sm.jpg` : "";
}

function renderBookCard(card, id, job) {
  const [cover, title, stage, bar, open] = card.querySelectorAll("img, h3, p, progress, a");
  card.dataset.status = job.status;
  title.textContent = job.book?.title || "Your book";
  const src = job.status === "missing" ? "" : bookCover(id, job);
  if (src && cover.getAttribute("src") !== src) cover.src = src;
  cover.hidden = !src;
  const { done = 0, total = 0 } = job.progress ?? {};
  bar.hidden = job.status !== "making";
  bar.max = total || 1;
  bar.value = done;
  open.hidden = job.status === "failed" || job.status === "missing";
  if (job.status === "ready") {
    const pages = job.book?.pages?.length ?? 0;
    stage.textContent = pages ? `Ready · ${pages} pages` : "Ready";
  } else if (job.status === "failed") {
    stage.textContent = job.error || "The book could not be made.";
  } else if (job.status === "missing") {
    stage.textContent = "This book is no longer available.";
  } else {
    stage.textContent = `${BOOK_STAGES[job.stage] ?? "Getting started"}…${total ? ` ${done} of ${total}` : ""}`;
  }
}

/** Poll a book card's status every few seconds while it is on screen and still being made. */
async function watchBook(card, id) {
  bookVisibility.observe(card);
  for (let delay = 0; ; delay = BOOK_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!card.isConnected) break;
    if (document.hidden || card.dataset.visible === "false") continue;
    try {
      const response = await api(`${API.books}/${encodeURIComponent(id)}`, { cache: "no-store" });
      if (response.ok) renderBookCard(card, id, await response.json());
      else if (response.status === 404) renderBookCard(card, id, { status: "missing" });
    } catch (error) {
      console.warn("Could not check the book.", error);
    }
    if (!card.isConnected || ["ready", "failed", "missing"].includes(card.dataset.status)) break;
  }
  bookVisibility.unobserve(card);
}

export function renderMemories() {
  scrapbook.replaceChildren();
  const shown = memories.filter(({ image }) => image);
  scrapbookEmpty.hidden = shown.length > 0;
  for (const entry of shown) {
    const item = document.createElement("li");
    const card = document.createElement("figure");
    card.className = "memory-card";
    const photo = document.createElement("img");
    photo.src = entry.image;
    photo.alt = entry.caption;
    photo.loading = "lazy";
    const label = document.createElement("h3");
    label.textContent = entry.label;
    const caption = document.createElement("p");
    caption.textContent = entry.caption;
    const time = document.createElement("time");
    time.dateTime = entry.time;
    time.textContent = new Date(entry.time).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const details = document.createElement("figcaption");
    const share = shareButton(() => ({ image: entry.image, source: entry.source ?? "phone", kind: "memory", label: entry.label, caption: entry.caption }),
      { shared: entry.shared, onShared: () => markShared(entry) });
    details.append(label, caption, time, share);
    card.append(photo, details);
    item.append(card);
    scrapbook.append(item);
  }
}

// Send saved memories to the laptop server so the post-trip recap can use them.
export function recentConversation() {
  return [...transcript.querySelectorAll(":scope > li")].slice(-6).map((row) => ({
    role: row.dataset.role,
    text: row.querySelector("p")?.textContent ?? "",
  }));
}

function sessionHash(session) {
  return "#chat/" + encodeURIComponent(session.id);
}

export function selectedSession() {
  return sessions.find((session) => session !== activeConversation && sessionHash(session) === location.hash);
}

function sessionDate(session) {
  return new Date(session.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

export function showChat() {
  if (selectedSession()) history.back();
  else if (["#library", "#settings"].includes(location.hash) || location.hash.startsWith("#chat/")) location.hash = "chat";
}

async function deleteSession(session) {
  if (session === activeConversation) hooks.resetConversation();
  if (selectedSession() === session) {
    history.replaceState(null, "", "#chat");
  }
  await removeSession(session);
  if (!pastChat.hidden && !selectedSession()) syncHistoryView();
}

export function syncHistoryView() {
  const session = selectedSession();
  const wasOpen = !pastChat.hidden;
  pastChat.hidden = !session;
  cameraScreen.inert = Boolean(session);
  if (session) {
    const opening = session.turns.find(turn => turn.role === "user")?.text;
    pastChatTitle.textContent = session.title && opening?.startsWith(session.title)
      ? opening.split("\n", 1)[0] : session.title || "Conversation";
    pastChatDate.textContent = sessionDate(session);
    pastChatDate.dateTime = new Date(session.startedAt).toISOString();
    pastChatEmpty.hidden = session.turns.length > 0;
    pastChatTurns.replaceChildren(...session.turns.map(recordedRow));
    pastChatTurns.parentElement.scrollTop = 0;
    pastChatTitle.focus({ preventScroll: true });
  } else if (wasOpen && !chat.hidden) {
    openSidebar.focus();
  }
  const routeHeader = !settingsPanel.hidden ? settingsPanel.querySelector("header")
    : !library.hidden ? library.querySelector("header")
    : session ? pastChat.querySelector("header") : document.body;
  const chip = document.querySelector("#screen-chip");
  if (chip.parentElement !== routeHeader) routeHeader.append(chip);
  renderHistory();
}

export function renderHistory() {
  const selected = selectedSession();
  const heading = document.querySelector("#thread-title");
  heading.textContent = activeConversation?.turns.find(turn => turn.role === "user")?.text.split("\n", 1)[0] || "New chat";
  heading.title = heading.textContent;
  historyEmpty.hidden = sessions.length > 0;
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  let lastDay;
  historyList.replaceChildren(...sessions.flatMap((session) => {
    const row = document.createElement("li");
    row.className = "history-entry";
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "history-select";
    const isActive = activeConversation === session;
    const isLive = currentCall?.conversation === session;
    if (selected === session || (isActive && !selected && !["#library", "#settings"].includes(location.hash))) {
      entry.setAttribute("aria-current", "page");
    }
    const label = document.createElement("span");
    label.className = "history-label";
    const title = document.createElement("strong");
    title.textContent = session.title || "Conversation";
    label.append(title);
    if (isLive) {
      const live = document.createElement("span");
      live.className = "history-live";
      live.textContent = "Live";
      label.append(live);
    }
    const meta = document.createElement("small");
    meta.className = "history-meta";
    const started = new Date(session.startedAt);
    meta.textContent = started.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    entry.append(label, meta);
    entry.addEventListener("click", () => {
      setSidebar(false);
      if (isActive) showChat();
      else if (selectedSession()) {
        history.replaceState(history.state, "", sessionHash(session));
        syncHistoryView();
      } else {
        if (["#library", "#settings"].includes(location.hash)) history.pushState(null, "", "#chat");
        location.hash = sessionHash(session);
      }
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "icon history-delete";
    remove.setAttribute("aria-label", "Delete " + title.textContent);
    remove.textContent = "×";
    remove.addEventListener("click", () => deleteSession(session));
    row.append(entry, remove);
    const day = started.toDateString();
    if (lastDay === day) return [row];
    lastDay = day;
    const group = document.createElement("li");
    group.className = "history-day";
    group.textContent = day === today.toDateString() ? "Today" : day === yesterday.toDateString() ? "Yesterday" :
      started.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
    return [group, row];
  }));
}

export function setSidebar(open) {
  const wasOpen = !backdrop.hidden;
  sidebar.hidden = !open;
  backdrop.hidden = !open;
  chat.inert = library.inert = settingsPanel.inert = open;
  settingsMenu.setAttribute("aria-expanded", String(open));
  openSidebar.setAttribute("aria-expanded", String(open));
  libraryMenu.setAttribute("aria-expanded", String(open));
  pastChatMenu.setAttribute("aria-expanded", String(open));
  if (open) requestAnimationFrame(() => {
    if (!backdrop.hidden) closeSidebar.focus();
  });
  else if (wasOpen) (!settingsPanel.hidden ? settingsMenu : chat.hidden ? libraryMenu : pastChat.hidden ? openSidebar : pastChatMenu).focus();
}

settingsMenu.addEventListener("click", () => setSidebar(true));
openSidebar.addEventListener("click", () => setSidebar(true));
pastChatMenu.addEventListener("click", () => setSidebar(true));
backToChat.addEventListener("click", showChat);
pastChatContinue.addEventListener("click", () => {
  const session = selectedSession();
  if (!session) return;
  // Ends a call on the conversation open now and clears the composer, then picks this one up.
  hooks.resetConversation();
  continueConversation(session);
  showConversation(session);
  history.replaceState(null, "", "#chat");
  syncHistoryView();
  document.querySelector("#transcript-toggle").focus();
});
pastChatDelete.addEventListener("click", () => {
  const session = selectedSession();
  if (session) deleteSession(session);
});
closeSidebar.addEventListener("click", () => setSidebar(false));
backdrop.addEventListener("click", () => setSidebar(false));
sidebar.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setSidebar(false);
});
