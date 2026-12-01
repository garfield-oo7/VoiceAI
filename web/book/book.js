import { api, requireSignIn } from "../auth.js";
import { renderBook } from "../create/makers/storybook.js";

const signedInAs = await requireSignIn();

const POLL_MS = 2000;
const STAGES = {
  research: "Looking things up",
  planning: "Planning the pages",
  illustrating: "Drawing the pictures",
  narrating: "Recording the narration",
  sound: "Adding music and sounds",
};

const find = id => document.getElementById(id);
const progress = find("progress");
const message = find("message");
const retry = find("retry");
const container = find("book");
const reel = {
  box: find("reel"), status: find("reel-status"), make: find("reel-make"), watch: find("reel-watch"),
  download: find("reel-download"), player: find("reel-player"), video: find("reel-video"),
};
const id = new URLSearchParams(location.search).get("id");
/** What each failed step left out of the book, in the reader's words. */
const PARTS = { research: "research", audio: "narration", sheet: "pictures", art: "pictures", ambience: "sounds", music: "music" };
let shown = false;
let failures = 0;
/** What Try again does: load the book again ("load"), or make its failed parts again ("make"). */
let retryAction = null;

function showMessage(title, text, { retry: action = null } = {}) {
  find("message-title").textContent = title;
  find("message-text").textContent = text;
  retryAction = action;
  retry.hidden = !action;
  message.hidden = false;
  progress.hidden = true;
}

/**
 * A book that is shown but has parts that failed says which, with Try again. Making them again spends the maker's
 * OpenAI key, which a guest's reader tab does not hold, so a guest tries again from Sidekick.
 */
function showFailedParts(job) {
  const parts = [...new Set(job.failures.map(({ kind }) => PARTS[kind]).filter(Boolean))];
  const what = parts.length ? `Some ${parts.join(", ")} couldn't be made.` : "Some of this book couldn't be made.";
  if (signedInAs === "guest") showMessage("Part of this book is missing", `${what} Try again from Sidekick.`);
  else showMessage("Part of this book is missing", `${what} Try again to make the missing parts.`, { retry: "make" });
}

function showProgress(text, state = "working") {
  progress.textContent = text;
  progress.dataset.state = state;
  progress.hidden = false;
}

function showBook(book) {
  if (!book?.pages?.length) return;
  renderBook(container, book);
  document.title = `${book.title} · Sidekick`;
  shown = true;
}

/** The "Make video" control for a ready book. Returns true while the video is being made. */
function renderReel(job) {
  reel.box.hidden = job.status !== "ready";
  if (reel.box.hidden) return false;
  const { status = null, url = null, error = null, progress: steps = null } = job.reel ?? {};
  reel.make.hidden = status === "making" || status === "ready";
  reel.make.disabled = false;
  reel.make.textContent = status === "failed" ? "Try the video again" : "Make video";
  reel.status.hidden = status !== "making" && status !== "failed";
  reel.status.dataset.state = status ?? "";
  reel.status.textContent = status === "failed"
    ? error || "The video could not be made."
    : steps?.total ? `Making the video · ${steps.done} of ${steps.total}` : "Making the video…";
  reel.watch.hidden = reel.download.hidden = status !== "ready";
  if (status === "ready" && reel.download.getAttribute("href") !== url) {
    reel.download.href = url;
    reel.download.download = `${(job.book?.title || "Book").replace(/[\\/:*?"<>|]+/g, "")}.mp4`;
    reel.video.src = url;
  }
  return status === "making";
}

function render(job) {
  message.hidden = true;
  showBook(job.book);
  if (job.status === "making") {
    const step = STAGES[job.stage] ?? "Getting started";
    const { done = 0, total = 0 } = job.progress ?? {};
    showProgress(total ? `${step} · ${done} of ${total} done` : `${step}…`);
    return true;
  }
  if (shown && job.failures?.length && job.status !== "draft") {
    showFailedParts(job);
  } else if (job.status === "ready") {
    progress.hidden = true;
  } else if (job.status === "failed") {
    if (shown) showProgress("Some of this book couldn't be made.", "failed");
    else showMessage("This book couldn't be made", job.error || "Something went wrong while making it.");
  } else if (!shown) {
    showMessage("This book hasn't been started yet", "Finish the questions in Sidekick, then come back here.");
  }
  return false;
}

async function poll() {
  let keepPolling = false;
  try {
    const response = await api(`/api/books/${encodeURIComponent(id)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) {
      showMessage("We couldn't find that book", "The link may be wrong, or the book was deleted.");
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const job = await response.json();
    const making = render(job);
    keepPolling = renderReel(job) || making;
    failures = 0;
  } catch {
    failures++;
    if (!shown && failures === 1) {
      showMessage("Couldn't load this book", "Check your connection and try again.", { retry: "load" });
      return;
    }
    showProgress("Lost the connection. Trying again…", "retrying");
    keepPolling = true;
  }
  if (keepPolling) setTimeout(poll, POLL_MS * Math.min(failures + 1, 5));
}

reel.make.addEventListener("click", async () => {
  reel.make.disabled = true;
  try {
    const response = await api(`/api/books/${encodeURIComponent(id)}/reel`, { method: "POST", signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error);
  } catch (error) {
    reel.status.textContent = error.message || "Could not start the video. Try again.";
    reel.status.dataset.state = "failed";
    reel.status.hidden = false;
    reel.make.disabled = false;
    return;
  }
  reel.make.hidden = true;
  void poll();
});

reel.watch.addEventListener("click", () => {
  reel.player.showModal();
  void reel.video.play().catch(() => {});
});

reel.player.addEventListener("close", () => reel.video.pause());

retry.addEventListener("click", async () => {
  failures = 0;
  message.hidden = true;
  if (retryAction === "make") {
    showProgress("Starting again…");
    try {
      const response = await api(`/api/books/${encodeURIComponent(id)}/make`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error);
    } catch (error) {
      showMessage("Couldn't start again", error.message || "Check your connection and try again.", { retry: "make" });
      return;
    }
  } else {
    showProgress("Loading…");
  }
  void poll();
});

if (id) {
  showProgress("Loading…");
  void poll();
} else {
  showMessage("No book to show", "This page needs a book link from Sidekick.");
}
