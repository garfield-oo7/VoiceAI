import { filterFor, paletteFor, readableColour } from "./theme.js";

const stylesheetUrl = new URL("./storybook.css", import.meta.url).href;
const mountedBooks = new WeakMap();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, label = text) {
  const node = element("button", "", text);
  node.type = "button";
  node.setAttribute("aria-label", label);
  return node;
}

const BOOK_FONTS = {
  Photo: 'system-ui, sans-serif',
  Watercolour: 'Georgia, serif',
  Crayon: '"Comic Neue", "Chalkboard SE", "Comic Sans MS", cursive',
  Comic: '"Arial Black", Impact, system-ui, sans-serif',
  Pastel: 'Georgia, serif',
  Vintage: '"Book Antiqua", "Palatino Linotype", Georgia, serif',
};

export function applyBookStyle(root, style) {
  const [background, accent, text] = paletteFor(style);
  const type = style?.imageStyle;
  if (type) {
    root.dataset.imageStyle = type;
    root.style.setProperty("--book-filter", filterFor(style));
    if (Object.hasOwn(BOOK_FONTS, type)) root.style.setProperty("--book-font", BOOK_FONTS[type]);
  }
  if (background || type === "Watercolour") {
    const paper = background || "#faf0dd";
    const ink = readableColour(paper, text);
    root.style.setProperty("--book-paper", type === "Watercolour" ? `color-mix(in srgb, ${paper}, #faf0dd 22%)` : paper);
    root.style.setProperty("--book-ink", ink);
    root.style.setProperty("--book-highlight-ink", readableColour("#ffd867", ink));
  }
  if (accent) {
    root.style.setProperty("--book-accent", accent);
    root.style.setProperty("--book-action", accent);
    root.style.setProperty("--book-action-ink", readableColour(accent, text));
    root.style.setProperty("--book-control-ink", readableColour("#ffffff", text));
  }
}

const ALIGNMENT_LOOKAHEAD = 20;

// Start time in seconds of each word range ({ start, end } offsets into text), read from an
// ElevenLabs alignment. Whitespace and characters the voice added are skipped. Returns null
// when more than a tenth of the text can't be found, so the caller falls back to estimating.
export function wordTimes(text, wordRanges, alignment) {
  const spoken = alignment.characters.join("");
  const spokenStarts = alignment.characters.flatMap((character, index) =>
    Array(character.length).fill(alignment.character_start_times_seconds[index]));
  const textStarts = [];
  let letters = 0;
  let unmatched = 0;
  for (let textIndex = 0, spokenIndex = 0; textIndex < text.length; textIndex++) {
    if (/\s/.test(text[textIndex])) continue;
    letters++;
    const found = spoken.indexOf(text[textIndex], spokenIndex);
    if (found === -1 || found - spokenIndex > ALIGNMENT_LOOKAHEAD) {
      unmatched++;
    } else {
      textStarts[textIndex] = spokenStarts[found];
      spokenIndex = found + 1;
    }
  }
  if (unmatched > letters / 10) return null;

  let previous = 0;
  return wordRanges.map(({ start, end }) => {
    previous = Math.max(previous, textStarts.slice(start, end).find(time => time !== undefined) ?? previous);
    return previous;
  });
}

function wordIndexAt(times, seconds) {
  let low = 0;
  let high = times.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (times[middle] <= seconds) low = middle;
    else high = middle - 1;
  }
  return low;
}

function appendWords(parent, text, offset = 0, words = []) {
  for (const part of text.split(/(\s+)/)) {
    if (part.trim()) {
      const span = element("span", "", part);
      words.push({ span, start: offset, end: offset + part.length });
      parent.append(span);
    } else if (part) {
      parent.append(part);
    }
    offset += part.length;
  }
  return words;
}

// The flip book both renderers share: sheets, page turns (arrows, dots, keys, swipe), print, and
// Read to me / Auto-play with the spoken word highlighted. Each entry is
// { id, label, sheet, words: { span, start, end }[], narration: null | { key, load } }, where
// load() resolves to { blob } or { url }, plus word start times or null to estimate them.
function mountFlipBook(container, { label, style, className, narrationAudio = () => new Audio(), onTurn, onDispose }) {
  if (!Array.from(document.querySelectorAll("link[rel=stylesheet]")).some(link => link.href === stylesheetUrl)) {
    const link = element("link");
    link.rel = "stylesheet";
    link.href = stylesheetUrl;
    document.head.append(link);
  }

  mountedBooks.get(container)?.();
  const lifetime = new AbortController();
  const root = element("section", className ? `sk-book ${className}` : "sk-book");
  applyBookStyle(root, style);
  root.tabIndex = 0;
  root.setAttribute("aria-label", label);
  const stage = element("div", "sk-book__stage");
  const controls = element("div", "sk-book__controls");
  const dots = element("div", "sk-book__dots");
  const previous = button("←", "Previous page");
  const next = button("→", "Next page");
  const read = button("🔊 Read to me");
  const autoplay = button("Auto-play");
  const print = button("Print / Save as PDF");
  const status = element("p", "sk-book__status");
  status.setAttribute("role", "status");
  controls.append(previous, next, read, autoplay, print);
  root.append(stage, dots, controls, status);
  container.replaceChildren(root);

  let entries = [];
  let pageDots = [];
  let index = 0;
  let shownId;
  let auto = false;
  let playback = null;
  let touchStart = null;
  const cachedNarration = new Map();
  const observer = new MutationObserver(() => {
    if (!root.isConnected) dispose();
  });

  function setEntries(nextEntries) {
    const currentId = entries[index]?.id;
    entries = nextEntries;
    entries.forEach((entry, position) => {
      if (stage.children[position] !== entry.sheet) stage.insertBefore(entry.sheet, stage.children[position] ?? null);
    });
    while (stage.children.length > entries.length) stage.lastElementChild.remove();
    while (pageDots.length < entries.length) {
      const pageIndex = pageDots.length;
      const dot = button("•");
      dot.addEventListener("click", () => goTo(pageIndex));
      dots.append(dot);
      pageDots.push(dot);
    }
    while (pageDots.length > entries.length) pageDots.pop().remove();
    entries.forEach((entry, position) => pageDots[position].setAttribute("aria-label", entry.label));

    const kept = entries.findIndex(entry => entry.id === currentId);
    index = kept === -1 ? Math.max(0, Math.min(index, entries.length - 1)) : kept;
    if (playback && entries[index]?.narration?.key !== playback.key) stopReading();
    showPage();
    if (auto && !playback && entries[index]?.narration) void readPage();
  }

  function stopReading() {
    if (!playback) return;
    const { audio, url, frame, word, listeners } = playback;
    playback = null;
    listeners.abort();
    cancelAnimationFrame(frame);
    word?.classList.remove("sk-book__word--active");
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    if (url) URL.revokeObjectURL(url);
    read.textContent = "🔊 Read to me";
    read.setAttribute("aria-label", read.textContent);
  }

  function setAuto(value) {
    auto = value;
    autoplay.setAttribute("aria-pressed", String(auto));
  }

  function showPage(direction = "") {
    stage.dataset.direction = direction;
    for (const [pageIndex, entry] of entries.entries()) {
      entry.sheet.hidden = pageIndex !== index;
      pageDots[pageIndex].setAttribute("aria-current", pageIndex === index ? "page" : "false");
    }
    previous.disabled = index === 0;
    next.disabled = index >= entries.length - 1;
    if ([previous, next].some(arrow => arrow.disabled && arrow === document.activeElement)) root.focus();
    read.disabled = autoplay.disabled = !entries[index]?.narration;
    if (entries[index]?.id !== shownId) {
      shownId = entries[index]?.id;
      status.textContent = "";
      onTurn?.(entries[index], index);
    }
  }

  function goTo(pageIndex) {
    if (pageIndex === index || !entries[pageIndex]) return;
    stopReading();
    const direction = pageIndex > index ? "next" : "previous";
    index = pageIndex;
    showPage(direction);
    if (!auto) return;
    if (entries[index].narration) void readPage();
    else if (entries[index].words.length) status.textContent = "This page's narration is still being made.";
    else setAuto(false);
  }

  async function readPage() {
    const entry = entries[index];
    if (!entry?.narration || playback) return;
    const { id, narration } = entry;
    const request = { key: narration.key, listeners: new AbortController() };
    playback = request;
    if (root.isConnected) observer.observe(document.body, { childList: true, subtree: true });
    status.textContent = "";
    read.textContent = "■ Stop reading";
    read.setAttribute("aria-label", read.textContent);

    try {
      if (!cachedNarration.has(narration.key)) {
        const result = Promise.resolve().then(narration.load).catch(error => {
          cachedNarration.delete(narration.key);
          throw error;
        });
        cachedNarration.set(narration.key, result);
      }
      const { blob, url, times } = await cachedNarration.get(narration.key);
      if (playback !== request) return;

      if (blob) request.url = URL.createObjectURL(blob);
      const audio = narrationAudio();
      audio.src = request.url ?? url;
      request.audio = audio;
      const updateHighlight = () => {
        if (playback !== request) return;
        // Look the words up each frame: an update can rebuild this page's sheet mid-sentence.
        const words = entries.find(candidate => candidate.id === id)?.words ?? [];
        if (times || (Number.isFinite(audio.duration) && audio.duration > 0)) {
          const position = times
            ? wordIndexAt(times, audio.currentTime)
            : Math.min(words.length - 1, Math.floor(audio.currentTime / audio.duration * words.length));
          const word = words[position]?.span;
          if (word !== request.word) {
            request.word?.classList.remove("sk-book__word--active");
            word?.classList.add("sk-book__word--active");
            request.word = word;
          }
        }
        request.frame = requestAnimationFrame(updateHighlight);
      };

      audio.addEventListener("ended", () => {
        if (playback !== request) return;
        stopReading();
        const pageIndex = entries.findIndex(candidate => candidate.id === id);
        if (auto && pageIndex !== -1 && pageIndex < entries.length - 1) goTo(pageIndex + 1);
        else setAuto(false);
      }, { signal: request.listeners.signal });
      audio.addEventListener("error", () => {
        if (playback === request) narrationFailed();
      }, { signal: request.listeners.signal });
      await audio.play();
      if (playback === request) updateHighlight();
    } catch {
      if (playback === request) narrationFailed();
    }
  }

  function narrationFailed() {
    cachedNarration.delete(playback?.key);
    stopReading();
    setAuto(false);
    status.textContent = "Couldn't play the narration. Tap Read to me to try again.";
  }

  previous.addEventListener("click", () => goTo(index - 1));
  next.addEventListener("click", () => goTo(index + 1));
  read.addEventListener("click", () => {
    if (playback) {
      stopReading();
      setAuto(false);
    } else {
      void readPage();
    }
  });
  autoplay.addEventListener("click", () => {
    setAuto(!auto);
    if (auto) void readPage();
    else stopReading();
  });

  root.addEventListener("keydown", event => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    goTo(index + (event.key === "ArrowLeft" ? -1 : 1));
  });
  stage.addEventListener("touchstart", event => {
    const touch = event.changedTouches[0];
    touchStart = { x: touch.clientX, y: touch.clientY };
  }, { passive: true });
  stage.addEventListener("touchcancel", () => { touchStart = null; });
  stage.addEventListener("touchend", event => {
    if (!touchStart) return;
    const touch = event.changedTouches[0];
    const x = touch.clientX - touchStart.x;
    const y = touch.clientY - touchStart.y;
    touchStart = null;
    if (Math.abs(x) > 45 && Math.abs(x) > Math.abs(y)) goTo(index + (x < 0 ? 1 : -1));
  }, { passive: true });

  print.addEventListener("click", () => {
    root.dataset.print = "";
    window.addEventListener("afterprint", () => { delete root.dataset.print; }, {
      once: true,
      signal: lifetime.signal,
    });
    window.print();
  });

  function dispose() {
    lifetime.abort();
    observer.disconnect();
    stopReading();
    mountedBooks.delete(container);
    onDispose?.();
  }
  mountedBooks.set(container, dispose);
  // Watch for removal from mount, not only while reading, so music and ambience stop when the book goes away.
  if (root.isConnected) observer.observe(document.body, { childList: true, subtree: true });
  setAuto(false);
  return { root, controls, setEntries, goTo, get index() { return index; } };
}

export function renderStorybook(container, story, imageUrls, { narrate, style } = {}) {
  const book = mountFlipBook(container, { label: story.title, style });
  const pages = [{ text: story.title, imageIndex: 0 }, ...story.pages];
  book.setEntries(pages.map((page, index) => {
    const sheet = element("article", "sk-book__sheet");
    const pictureUrl = imageUrls[page.imageIndex];
    if (pictureUrl) {
      const picture = element("img", "sk-book__picture");
      picture.src = pictureUrl;
      picture.alt = "";
      sheet.append(picture);
    }
    const copy = element(index === 0 ? "h2" : "p", "sk-book__copy");
    const words = appendWords(copy, page.text);
    sheet.append(copy);
    return {
      id: index,
      label: index === 0 ? "Cover" : `Page ${index}`,
      sheet,
      words,
      narration: typeof narrate !== "function" ? null : {
        key: index,
        load: () => Promise.resolve(narrate(page.text)).then(narration => ({
          blob: narration instanceof Blob ? narration : narration.blob,
          times: narration.alignment ? wordTimes(page.text, words, narration.alignment) : null,
        })),
      },
    };
  }));
}

// Book manifest viewer (see the book contract): stories and travel scrapbooks that fill in while
// the book is being made. Calling it again for the same book, or handle.update(book), keeps the
// page on screen and any narration that is playing.

// The server saves music and ambience at -24 LUFS; narration arrives at about -24 LUFS and plays at
// full level. These gains put music about 9 LU under narration between reads and 18 LU under while
// it speaks, and ambience about 13 LU under throughout.
const MUSIC_LEVEL = 0.35;
const MUSIC_DUCKED = 0.125;
const AMBIENCE_LEVEL = 0.22;
const AMBIENCE_FADE_SECONDS = 0.5;
const SOUND_KEY = "sidekick.book.sound";
const mountedManifests = new WeakMap();

// One Web Audio graph per book: narration at full level, and a background bed (looping music,
// ducked while narration plays, plus page ambience that crossfades on page turns) behind the
// sound toggle. The graph is built on the first user gesture, as autoplay rules require.
function createMixer() {
  const narration = element("audio", "sk-book__narration");
  const music = element("audio");
  music.loop = true;
  const buffers = new Map();
  let graph = null;
  let soundOn = true;
  let musicUrl = null;
  let ambienceUrl = null;
  let ambience = null;
  try { soundOn = localStorage.getItem(SOUND_KEY) !== "off"; } catch {}

  function start() {
    if (graph) {
      if (graph.context.state === "suspended") void graph.context.resume();
      return;
    }
    const context = new AudioContext();
    const bus = (level, destination) => {
      const gain = context.createGain();
      gain.gain.value = level;
      gain.connect(destination);
      return gain;
    };
    const bed = bus(soundOn ? 1 : 0, context.destination);
    graph = {
      context,
      bed,
      music: bus(MUSIC_LEVEL, bed),
      ambience: bus(AMBIENCE_LEVEL, bed),
    };
    context.createMediaElementSource(narration).connect(bus(1, context.destination));
    context.createMediaElementSource(music).connect(graph.music);
    for (const type of ["playing", "pause", "ended", "emptied"]) narration.addEventListener(type, duck);
    syncMusic();
    void syncAmbience();
  }

  function duck() {
    if (!graph) return;
    const speaking = !narration.paused && !narration.ended;
    graph.music.gain.setTargetAtTime(speaking ? MUSIC_DUCKED : MUSIC_LEVEL, graph.context.currentTime, 0.15);
  }

  function syncMusic() {
    if (!graph || !musicUrl || music.getAttribute("src") === musicUrl) return;
    music.src = musicUrl;
    music.play().catch(() => {});
  }

  function decode(url) {
    if (!buffers.has(url)) {
      const buffer = fetch(url)
        .then(response => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.arrayBuffer();
        })
        .then(bytes => graph.context.decodeAudioData(bytes));
      buffer.catch(() => buffers.delete(url));
      buffers.set(url, buffer);
    }
    return buffers.get(url);
  }

  async function syncAmbience() {
    if (!graph || ambience?.url === ambienceUrl) return;
    const now = graph.context.currentTime;
    if (ambience) {
      const { gain, source } = ambience;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(0, now + AMBIENCE_FADE_SECONDS);
      source.stop(now + AMBIENCE_FADE_SECONDS + 0.05);
      ambience = null;
    }
    const url = ambienceUrl;
    if (!url) return;
    let buffer;
    try {
      buffer = await decode(url);
    } catch {
      return;
    }
    // A newer page turn, or a second call for the same url, may have got here first.
    if (!graph || ambienceUrl !== url || ambience) return;
    const startAt = graph.context.currentTime;
    const source = graph.context.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    const gain = graph.context.createGain();
    gain.gain.setValueAtTime(0, startAt);
    gain.gain.linearRampToValueAtTime(1, startAt + AMBIENCE_FADE_SECONDS);
    source.connect(gain).connect(graph.ambience);
    source.start(startAt);
    ambience = { url, gain, source };
  }

  return {
    narration,
    start,
    get soundOn() { return soundOn; },
    setSound(on) {
      soundOn = on;
      try { localStorage.setItem(SOUND_KEY, on ? "on" : "off"); } catch {}
      graph?.bed.gain.setTargetAtTime(on ? 1 : 0, graph.context.currentTime, 0.08);
    },
    setMusic(url) {
      musicUrl = url;
      syncMusic();
    },
    setAmbience(url) {
      ambienceUrl = url;
      void syncAmbience();
    },
    dispose() {
      narration.pause();
      music.pause();
      void graph?.context.close();
      graph = null;
    },
  };
}

function bookAssetUrl(book, assetId) {
  return `/api/books/${encodeURIComponent(book.id)}/assets/${encodeURIComponent(assetId)}.jpg`;
}

function picture(url, className, alt = "") {
  if (!url) {
    const pending = element("div", `${className} sk-book__pending`, "Drawing…");
    pending.setAttribute("role", "img");
    pending.setAttribute("aria-label", "Picture on its way");
    return pending;
  }
  const image = element("img", className);
  image.src = url;
  image.alt = alt;
  image.loading = "lazy";
  return image;
}

// Generated art that changes while the book is open: a placeholder while it draws, a soft preview if one
// streams in, then the final picture. Each new picture decodes before it replaces the shown one, so the page
// never flashes empty. The final picture is revealed once, sharpening from the top over a blurred copy.
function drawnPicture(className, illustration, fallbackUrl = null) {
  // The art frame is set by the illustration, not its url, so the placeholder and the picture share one box.
  const view = art => ({
    url: art?.url ?? fallbackUrl,
    partial: Boolean(art?.url && art.partial),
    final: Boolean(art?.url && !art.partial),
    className: `${className}${art ? " sk-book__picture--art" : ""}${art?.url && art.partial ? " sk-book__picture--partial" : ""}`,
  });
  let shown = view(illustration);
  let node = picture(shown.url, shown.className);
  const note = element("p", "sk-book__drawing", "Drawing…");
  note.hidden = !shown.partial;
  let wanted = null;

  function reveal(target) {
    const frame = element("div", `${target.className} sk-book__reveal`);
    const [blurred, sharp] = [shown.url ?? target.url, target.url].map(url => {
      const image = element("img");
      image.src = url;
      image.alt = "";
      return image;
    });
    frame.append(blurred, sharp);
    // A page hidden when the art lands plays the reveal when first shown. Once it ends, or is cut short by a
    // page turn, the sharp image stands alone so the reveal never replays.
    const settle = () => {
      if (node !== frame) return;
      sharp.className = target.className;
      frame.replaceWith(sharp);
      node = sharp;
    };
    sharp.addEventListener("animationend", settle, { once: true });
    sharp.addEventListener("animationcancel", settle, { once: true });
    return frame;
  }

  async function set(next) {
    const target = view(next);
    if (target.url === shown.url && target.className === shown.className) return;
    wanted = target;
    if (target.url && target.url !== shown.url) {
      const probe = new Image();
      probe.src = target.url;
      try {
        await probe.decode();
      } catch {
        return;
      }
      if (wanted !== target) return;
    }
    const replacement = target.final && !shown.final ? reveal(target) : picture(target.url, target.className);
    node.replaceWith(replacement);
    node = replacement;
    shown = target;
    note.hidden = !target.partial;
  }
  return { nodes: [node, note], set };
}

function photoFigure(book, photo, className) {
  const figure = element("figure", className);
  figure.append(picture(bookAssetUrl(book, photo.assetId), "sk-book__photo", photo.caption));
  if (photo.caption) figure.append(element("figcaption", "", photo.caption));
  return figure;
}

// Words to highlight and the text they index into. A page with several speakers shows its
// narration lines as one flowing paragraph, each coloured by speaker; word offsets index the
// lines joined with no space, as the dialogue audio's alignment does.
function pageCopy(page, book) {
  const speakerIds = [...new Set((page.audio?.speakers ?? page.lines ?? []).map(line => line.speakerId))];
  const lineSpeakers = new Set((page.lines ?? []).map(line => line.speakerId));
  if (speakerIds.length < 2 || lineSpeakers.size < 2) {
    const copy = element("p", "sk-book__copy");
    return { copy, words: appendWords(copy, page.text ?? ""), text: page.text ?? "" };
  }

  const copy = element("p", "sk-book__copy sk-book__copy--voices");
  const legend = element("p", "sk-book__speakers");
  const castIndex = id => Math.max(0, book.cast?.findIndex(member => member.id === id) ?? 0);
  for (const id of lineSpeakers) {
    const chip = element("span", "sk-book__speaker", book.cast?.find(member => member.id === id)?.name ?? id);
    chip.dataset.voice = String(castIndex(id) % 5);
    legend.append(chip);
  }
  const words = [];
  let offset = 0;
  for (const [i, line] of page.lines.entries()) {
    const span = element("span", "sk-book__line");
    span.dataset.voice = String(castIndex(line.speakerId) % 5);
    appendWords(span, line.text, offset, words);
    offset += line.text.length;
    copy.append(...(i ? [" ", span] : [span]));
  }
  const wrapper = element("div", "sk-book__voices");
  wrapper.append(legend, copy);
  return { copy: wrapper, words, text: page.lines.map(line => line.text).join("") };
}

function citations(fact, book, onCite) {
  const marks = [];
  for (const sourceId of fact.sourceIds ?? []) {
    const number = book.sources.findIndex(source => source.id === sourceId) + 1;
    if (!number) continue;
    const mark = element("sup", "sk-book__cite");
    const link = element("a", "", `[${number}]`);
    link.href = book.sources[number - 1].url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", `Source ${number}: ${book.sources[number - 1].title}`);
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      if (onCite(sourceId)) event.preventDefault();
    });
    mark.append(link);
    marks.push(mark);
  }
  return marks;
}

function quizBlock(quiz) {
  const block = element("div", "sk-book__quiz");
  block.append(element("p", "sk-book__question", quiz.question));
  const options = element("div", "sk-book__options");
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", quiz.question);
  const feedback = element("p", "sk-book__feedback");
  feedback.setAttribute("role", "status");
  const choices = quiz.options.map((option, choice) => {
    const pick = button(option);
    pick.addEventListener("click", () => {
      if (choice === quiz.answer) {
        pick.dataset.result = "right";
        feedback.textContent = "Yes, that's it!";
        for (const other of choices) other.disabled = other !== pick;
      } else {
        pick.dataset.result = "wrong";
        pick.disabled = true;
        feedback.textContent = "Not quite. Have another go.";
      }
    });
    options.append(pick);
    return pick;
  });
  block.append(options, feedback);
  return block;
}

function bookSheet(page, book, onCite) {
  const sheet = element("article", `sk-book__sheet sk-book__sheet--${page.layout}`);
  const heading = page.heading ? element("h3", "sk-book__heading", page.heading) : null;
  const { copy, words, text } = pageCopy(page, book);
  const photos = page.photos ?? [];
  const hasText = Boolean(text.trim());
  let art = null;

  if (page.layout === "cover") {
    // The cover illustration once it's drawn, else the first photo, else a placeholder.
    const photo = photos[0] ?? book.pages.flatMap(other => other.photos ?? [])[0];
    const fallback = photo ? bookAssetUrl(book, photo.assetId) : null;
    if (fallback || page.illustration) {
      art = drawnPicture("sk-book__picture sk-book__picture--cover", page.illustration, fallback);
      sheet.append(...art.nodes);
    }
    sheet.append(element("h2", "sk-book__title", book.title));
    if (heading) sheet.append(heading);
  } else if (page.layout === "scrapbook") {
    if (heading) sheet.append(heading);
    const board = element("div", "sk-book__board");
    const tiles = photos.slice(0, 3).map(photo => photoFigure(book, photo, "sk-book__polaroid"));
    if (page.illustration) {
      // The page's drawing is pinned up with the photos as a framed art card.
      const card = element("figure", "sk-book__polaroid sk-book__artcard");
      art = drawnPicture("sk-book__picture", page.illustration);
      card.append(...art.nodes);
      tiles.push(card);
    }
    board.dataset.photos = String(tiles.length);
    tiles.forEach((tile, position) => {
      tile.style.gridArea = `p${position + 1}`;
      board.append(tile);
    });
    const card = element("div", "sk-book__facts");
    card.style.gridArea = "card";
    if (hasText) card.append(copy);
    if (page.facts?.length) {
      const list = element("ul");
      for (const fact of page.facts) {
        const item = element("li", "", fact.text);
        item.append(...citations(fact, book, onCite));
        list.append(item);
      }
      card.append(list);
    }
    board.append(card);
    sheet.append(board);
  } else {
    if (heading) sheet.append(heading);
    const gallery = element("div", "sk-book__gallery");
    if (page.layout === "photo" || page.layout === "illustration") {
      for (const photo of photos) gallery.append(photoFigure(book, photo, "sk-book__snapshot"));
    }
    if (page.layout === "illustration" && page.illustration) {
      art = drawnPicture("sk-book__picture sk-book__picture--art", page.illustration);
      sheet.append(...art.nodes);
    } else if (page.illustration) {
      // On any other page the drawing is one more panel beside the photos.
      const panel = element("figure", "sk-book__snapshot");
      art = drawnPicture("sk-book__picture", page.illustration);
      panel.append(...art.nodes);
      gallery.append(panel);
    }
    if (gallery.childElementCount) sheet.append(gallery);
  }

  if (page.layout !== "scrapbook" && hasText) sheet.append(copy);

  if (page.layout === "timeline" && page.timeline?.length) {
    const list = element("ol", "sk-book__timeline");
    for (const moment of page.timeline) {
      const item = element("li");
      item.append(element("strong", "", moment.label), element("span", "", moment.text));
      list.append(item);
    }
    sheet.append(list);
  }

  if (page.layout === "sources") {
    const list = element("ol", "sk-book__sources");
    for (const source of book.sources) {
      const item = element("li");
      item.dataset.sourceId = source.id;
      const link = element("a", "", source.title || source.url);
      link.href = source.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.append(link);
      try { item.append(element("span", "sk-book__host", new URL(source.url).hostname.replace(/^www\./, ""))); } catch {}
      list.append(item);
    }
    if (!book.sources.length) list.append(element("li", "", "No web sources were used."));
    sheet.append(list);
  }

  if (page.quiz?.options?.length) sheet.append(quizBlock(page.quiz));

  const audio = page.audio?.url ? page.audio : null;
  return {
    id: page.id,
    sheet,
    words,
    setArt: art?.set ?? null,
    narration: audio && words.length ? {
      key: `${audio.url}\n${text}`,
      load: async () => ({ url: audio.url, times: audio.alignment ? wordTimes(text, words, audio.alignment) : null }),
    } : null,
  };
}

export function renderBook(container, book, { onPage } = {}) {
  const mounted = mountedManifests.get(container);
  if (mounted?.id === book.id && mounted.root.isConnected) {
    mounted.update(book);
    return mounted;
  }

  const mixer = createMixer();
  const gestures = new AbortController();
  const built = new Map();
  let current = book;

  const pageFor = entry => current.pages.find(page => page.id === entry?.id);
  const flip = mountFlipBook(container, {
    label: book.title,
    className: "sk-book--manifest",
    narrationAudio: () => {
      mixer.start();
      return mixer.narration;
    },
    onTurn: (entry, index) => {
      const page = pageFor(entry);
      mixer.setAmbience(page?.ambience?.url ?? null);
      if (page) onPage?.(page, index);
    },
    onDispose: () => {
      gestures.abort();
      mixer.dispose();
      mountedManifests.delete(container);
    },
  });
  flip.root.append(mixer.narration);
  for (const type of ["pointerdown", "keydown", "touchend"]) {
    document.addEventListener(type, (event) => {
      if (flip.root.contains(event.target)) mixer.start();
    }, { capture: true, signal: gestures.signal });
  }

  const sound = button("");
  const showSound = () => {
    sound.textContent = mixer.soundOn ? "♪ Sound on" : "♪ Sound off";
    sound.setAttribute("aria-label", sound.textContent);
    sound.setAttribute("aria-pressed", String(mixer.soundOn));
  };
  sound.addEventListener("click", () => {
    mixer.setSound(!mixer.soundOn);
    showSound();
  });
  showSound();
  flip.controls.append(sound);

  function cite(sourceId) {
    const target = current.pages.findIndex(page => page.layout === "sources");
    if (target === -1) return false;
    flip.goTo(target);
    const item = flip.root.querySelector(`.sk-book__sheet:not([hidden]) [data-source-id="${CSS.escape(sourceId)}"]`);
    item?.classList.add("sk-book__source--cited");
    item?.querySelector("a")?.focus();
    return true;
  }

  function update(nextBook) {
    current = nextBook;
    flip.root.dataset.kind = nextBook.kind;
    flip.root.setAttribute("aria-label", nextBook.title);
    const shared = JSON.stringify([nextBook.id, nextBook.title, nextBook.cast, nextBook.sources]);
    flip.setEntries(nextBook.pages.map((page, position) => {
      // New art swaps into the built sheet in place; anything else rebuilds the sheet.
      const artless = page.illustration && { ...page.illustration, url: null, partial: null };
      const key = JSON.stringify({ ...page, illustration: artless }) + shared;
      let entry = built.get(page.id);
      if (entry?.key !== key) {
        entry = { key, ...bookSheet(page, nextBook, cite) };
        built.set(page.id, entry);
      } else {
        void entry.setArt?.(page.illustration);
      }
      entry.label = position === 0 && page.layout === "cover" ? "Cover" : `Page ${position}`;
      return entry;
    }));
    mixer.setMusic(nextBook.music?.url ?? null);
    mixer.setAmbience(pageFor(nextBook.pages[flip.index])?.ambience?.url ?? null);
  }

  const handle = { id: book.id, root: flip.root, update };
  mountedManifests.set(container, handle);
  update(book);
  return handle;
}
