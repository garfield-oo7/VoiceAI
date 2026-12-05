/** Document PiP can also ship in other Chromium products. The orb is offered on the supported desktops. */
export function canPinSidekick(host) {
  if (typeof host.documentPictureInPicture?.requestWindow !== "function") return false;
  const { userAgent: ua, userAgentData, maxTouchPoints } = host.navigator;
  if (userAgentData?.mobile || /Android|Mobile|iPad|iPhone|iPod/i.test(ua) ||
      (maxTouchPoints > 1 && /Macintosh/.test(ua))) return false;
  const firefox = /Firefox\/(\d+)/.exec(ua);
  if (firefox) return Number(firefox[1]) >= 151;
  if (userAgentData?.brands?.length) {
    return userAgentData.brands.some(({ brand }) => brand === "Google Chrome" || brand === "Microsoft Edge");
  }
  return /(?:Chrome|Edg)\//.test(ua) && !/OPR\/|Vivaldi\/|SamsungBrowser\//.test(ua);
}

/** A request can settle after hangup or navigation. Only the current request may attach to the call. */
export function createOrbPip(api, mount) {
  let current = null;

  function close() {
    const entry = current;
    current = null;
    entry?.lifetime.abort();
    entry?.win?.close();
  }

  async function open({ currentShare } = {}) {
    if (currentShare && !currentShare()) return;
    if (current && !current.win && current.currentShare && !current.currentShare()) close();
    if (current) {
      if (!currentShare) current.win?.focus();
      return;
    }
    const entry = current = { currentShare, lifetime: new AbortController(), win: null, view: null };
    try {
      const win = await api.requestWindow({ width: 380, height: 480 });
      if (current !== entry) return win.close();
      if (currentShare && !currentShare()) {
        current = null;
        return win.close();
      }
      entry.win = win;
      win.addEventListener("pagehide", () => {
        if (current === entry) current = null;
        entry.lifetime.abort();
      }, { once: true });
      entry.view = mount(win, entry.lifetime.signal);
      if (!currentShare) entry.view?.orb?.focus();
    } catch (error) {
      if (current !== entry) return;
      close();
      throw error;
    }
  }

  return { open, close, get view() { return current?.view; } };
}

/** Create the controls in the new document. The opener keeps the call, draft, theme and screen capture. */
export function mountOrbView(win, signal, { attachVoiceKeys, attachOrb, attachTalkMode, attachComposer, toggleMute, interrupt, end, stopScreen }) {
  const doc = win.document;
  doc.title = "Sidekick";
  doc.documentElement.lang = document.documentElement.lang;
  const orbStyle = document.querySelector('link[href="live/orb.css"]');
  if (orbStyle.sheet) {
    const style = doc.createElement("style");
    style.textContent = Array.from(orbStyle.sheet.cssRules, rule => rule.cssText).join("\n");
    doc.head.append(style);
  } else {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = orbStyle.href;
    doc.head.append(link);
  }
  doc.body.className = "pinned";
  doc.body.innerHTML = `<main>
    <header><div class="identity"><strong>Sidekick</strong><span class="call-status" role="status"></span></div>
      <div class="controls"><button type="button" class="mute">Mute</button><button type="button" class="end">End call</button></div>
    </header>
    <div class="input-bar">
      <div class="talk-controls" role="group" aria-label="Microphone mode"></div>
      <span class="mic-status" role="status"></span>
    </div>
    <div class="reply-tools"><div class="talk-hint" hidden></div><button type="button" class="interrupt" hidden>Stop reply</button></div>
    <ol class="captions" aria-label="Conversation" tabindex="0"></ol>
    <aside class="screen-context" aria-label="Screen context">
    <div class="sharing"><span role="status"></span><button type="button">Stop sharing</button></div>
    <div class="question-visual" hidden><img alt="Snapshot used for your question"><span role="status"></span></div>
    </aside>
    <form><textarea rows="1" aria-label="Message" placeholder="Ask Sidekick"></textarea><button type="submit">Send</button></form>
  </main>`;
  const root = doc.querySelector("main");
  const orb = doc.importNode(document.querySelector("#voice-orb"), true);
  orb.querySelector(".start-label")?.remove();
  root.querySelector("header").prepend(orb);
  const interruptButton = root.querySelector(".interrupt");
  interruptButton.addEventListener("click", interrupt, { signal });
  const mute = root.querySelector(".mute");
  mute.addEventListener("click", toggleMute, { signal });
  root.querySelector(".end").addEventListener("click", end, { signal });
  root.querySelector(".sharing button").addEventListener("click", stopScreen, { signal });
  attachTalkMode(root.querySelector(".talk-controls"), orb, signal);
  attachOrb(orb, signal);
  signal.addEventListener("abort", attachVoiceKeys(win), { once: true });
  attachComposer(root.querySelector("form"), signal);

  const sharing = root.querySelector(".sharing");
  function syncPage() {
    doc.documentElement.dataset.theme = document.documentElement.dataset.theme;
  }
  const observer = new MutationObserver(syncPage);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  const transcript = document.querySelector("#transcript");
  const captions = root.querySelector(".captions");
  let follow = true;
  captions.addEventListener("scroll", () => {
    follow = captions.scrollHeight - captions.clientHeight - captions.scrollTop < 32;
  }, { signal });
  const resize = new win.ResizeObserver(() => {
    if (follow) captions.scrollTop = captions.scrollHeight;
  });
  resize.observe(captions);
  signal.addEventListener("abort", () => resize.disconnect(), { once: true });
  function syncCaptions() {
    const rows = transcript.querySelectorAll(":scope > li:nth-last-child(-n + 24)");
    for (const [index, row] of rows.entries()) {
      let caption = captions.children[index];
      if (!caption) {
        caption = doc.createElement("li");
        caption.append(doc.createElement("strong"), doc.createElement("p"));
        captions.append(caption);
      }
      caption.dataset.role = row.dataset.role;
      const speaker = row.querySelector(".speaker-label").textContent;
      const text = row.querySelector("p").textContent;
      if (caption.firstChild.textContent !== speaker) caption.firstChild.textContent = speaker;
      if (caption.lastChild.textContent !== text) caption.lastChild.textContent = text;
    }
    while (captions.children.length > rows.length) captions.lastChild.remove();
    if (follow) captions.scrollTop = captions.scrollHeight;
  }
  const captionObserver = new MutationObserver(syncCaptions);
  captionObserver.observe(transcript, { subtree: true, childList: true, characterData: true });
  signal.addEventListener("abort", () => captionObserver.disconnect(), { once: true });
  syncCaptions();
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  syncPage();
  return { root, orb, mute, interrupt: interruptButton, sharing, hint: root.querySelector(".talk-hint"), visual: root.querySelector(".question-visual"), mic: root.querySelector(".mic-status"), status: root.querySelector("header [role=status]") };
}
