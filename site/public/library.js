import { api } from "./auth.js";
const endpoint = "/library";
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Resolves true once the image is in the Library. */
export async function uploadLibraryImage(entry) {
  try {
    const response = await api(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(entry),
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    return true;
  } catch (error) {
    console.warn("Could not add image to the Library.", error);
    return false;
  }
}

export function setupLibrary({ chat, setSidebar }) {
  const panel = document.querySelector("#library");
  const link = document.querySelector("#library-link");
  const menu = document.querySelector("#library-menu");
  const heading = document.querySelector("#library-title");
  const scroll = document.querySelector("#library-scroll");
  const groups = document.querySelector("#library-groups");
  const empty = document.querySelector("#library-empty");
  const more = document.querySelector("#library-more");
  const viewer = document.querySelector("#library-viewer");
  const title = document.querySelector("#viewer-title");
  const photo = document.querySelector("#viewer-photo");
  const meta = document.querySelector("#viewer-meta");
  const caption = document.querySelector("#viewer-caption");
  const download = document.querySelector("#viewer-download");
  const previous = document.querySelector("#viewer-prev");
  const next = document.querySelector("#viewer-next");

  let view = null;
  let viewerIndex = 0;
  const observer = new IntersectionObserver(([entry]) => {
    if (entry.isIntersecting) void loadPage();
  }, { root: scroll, rootMargin: "200px" });

  function appendImages(state, entries) {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    for (const entry of entries) {
      const index = state.items.push(entry) - 1;
      const date = new Date(entry.createdAt);
      const day = date.toDateString();
      if (state.day !== day) {
        const group = document.createElement("section");
        const label = document.createElement("h2");
        label.textContent = day === now.toDateString() ? "Today" : day === yesterday.toDateString() ? "Yesterday" : fullDate.format(date);
        state.day = day;
        state.grid = document.createElement("div");
        state.grid.className = "library-grid";
        group.append(label, state.grid);
        groups.append(group);
      }
      const button = document.createElement("button");
      button.type = "button";
      button.className = "library-thumb";
      button.setAttribute("aria-label", (entry.label || "Image") + ", " + dateTime.format(date));
      button.addEventListener("click", () => {
        showImage(index);
        viewer.showModal();
      });
      const thumb = document.createElement("img");
      thumb.src = entry.url;
      thumb.alt = "";
      thumb.loading = "lazy";
      button.append(thumb);
      state.grid.append(button);
    }
  }

  function loadPage() {
    const state = view;
    if (!state || state.cursor === null) return;
    if (state.pending) return state.pending;
    observer.unobserve(more);
    more.hidden = false;
    more.disabled = true;
    more.textContent = "Loading images…";

    state.pending = (async () => {
      try {
        const query = state.cursor ? "?" + new URLSearchParams({ cursor: state.cursor }) : "";
        const response = await api(endpoint + query, { signal: state.abort.signal });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const { items, nextCursor } = await response.json();
        if (view !== state) return;
        appendImages(state, items);
        state.cursor = nextCursor;
        empty.hidden = Boolean(state.items.length);
        more.hidden = !nextCursor;
        more.textContent = "Load more";
        if (nextCursor) observer.observe(more);
        if (viewer.open) next.disabled = viewerIndex + 1 >= state.items.length && !nextCursor;
      } catch {
        if (view === state) more.textContent = "Could not load images. Retry";
      } finally {
        state.pending = null;
        if (view === state) more.disabled = false;
      }
    })();
    return state.pending;
  }

  function showImage(index) {
    const entry = view?.items[index];
    if (!entry) return;
    viewerIndex = index;
    const kind = entry.kind === "memory" ? "Memory" : "Look";
    title.textContent = entry.label || kind;
    photo.src = entry.url;
    photo.alt = entry.label || "Camera image";
    meta.textContent = dateTime.format(new Date(entry.createdAt)) + " · " + kind;
    const description = entry.caption || entry.prompt;
    caption.hidden = !description;
    caption.textContent = description || "";
    download.href = entry.url;
    download.download = entry.id + ".jpg";
    previous.disabled = index === 0;
    next.disabled = index + 1 >= view.items.length && view.cursor === null;
  }

  async function nextImage() {
    const index = viewerIndex + 1;
    if (index >= view.items.length) await loadPage();
    if (viewer.open) showImage(index);
  }

  function syncLocation() {
    const open = location.hash === "#library";
    if (open === Boolean(view)) return;
    panel.hidden = !open;
    chat.hidden = open;
    setSidebar(false);
    if (!open) {
      viewer.close();
      observer.disconnect();
      view.abort.abort();
      view = null;
      link.removeAttribute("aria-current");
      return;
    }
    link.setAttribute("aria-current", "page");
    view = { items: [], abort: new AbortController() };
    groups.replaceChildren();
    empty.hidden = true;
    scroll.scrollTop = 0;
    heading.focus({ preventScroll: true });
    void loadPage();
  }

  menu.addEventListener("click", () => setSidebar(true));
  link.addEventListener("click", () => setSidebar(false));
  more.addEventListener("click", loadPage);
  document.querySelector("#viewer-close").addEventListener("click", () => viewer.close());
  previous.addEventListener("click", () => showImage(viewerIndex - 1));
  next.addEventListener("click", nextImage);
  viewer.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft" && !previous.disabled) previous.click();
    if (event.key === "ArrowRight" && !next.disabled) next.click();
  });
  window.addEventListener("hashchange", syncLocation);
  syncLocation();
}
