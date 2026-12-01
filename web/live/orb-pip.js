/** Document PiP can also ship in other Chromium products. The orb is offered on the supported desktops. */
export function canPinSidekick(host) {
  if (typeof host.documentPictureInPicture?.requestWindow !== "function") return false;
  const { userAgent: ua, userAgentData, maxTouchPoints } = host.navigator;
  if (userAgentData?.mobile || /Android|Mobile|iPad|iPhone|iPod/i.test(ua) ||
      (maxTouchPoints > 1 && /Macintosh/.test(ua))) return false;
  const firefox = /Firefox\/(\d+)/.exec(ua);
  if (firefox) return Number(firefox[1]) >= 151;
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

  async function open() {
    if (current) {
      current.win?.focus();
      return;
    }
    const entry = current = { lifetime: new AbortController(), win: null, view: null };
    try {
      const win = await api.requestWindow({ width: 340, height: 240 });
      if (current !== entry) return win.close();
      entry.win = win;
      win.addEventListener("pagehide", () => {
        if (current === entry) current = null;
        entry.lifetime.abort();
      }, { once: true });
      entry.view = mount(win, entry.lifetime.signal);
    } catch (error) {
      if (current !== entry) return;
      close();
      throw error;
    }
  }

  return { open, close, get view() { return current?.view; } };
}
