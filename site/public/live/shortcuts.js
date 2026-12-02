const STORAGE_KEY = "sidekick.voiceShortcuts";
export const DEFAULT_SHORTCUTS = {
  talk: { code: "Space", key: " " },
  mute: { code: "KeyM", key: "m" },
  mode: "hold",
};

export function recordableKey(code) {
  return typeof code === "string" && code.length > 0 && !["Escape", "Unidentified"].includes(code);
}

function validBinding(binding) {
  return recordableKey(binding?.code) && typeof binding.key === "string" && binding.key.length > 0;
}

export function loadShortcuts(storage) {
  let saved;
  try { saved = JSON.parse((storage ?? localStorage).getItem(STORAGE_KEY)); } catch {}
  return {
    talk: validBinding(saved?.talk) ? saved.talk : DEFAULT_SHORTCUTS.talk,
    mute: validBinding(saved?.mute) ? saved.mute : DEFAULT_SHORTCUTS.mute,
    mode: saved?.mode === "tap" ? "tap" : "hold",
  };
}

export function saveShortcuts(shortcuts, storage) {
  try { (storage ?? localStorage).setItem(STORAGE_KEY, JSON.stringify(shortcuts)); } catch {}
}

const MODIFIER = /^(Alt|Control|Meta|Shift)(Left|Right)$/;

export function soloKey(event) {
  return (!event.altKey || event.code.startsWith("Alt"))
    && (!event.ctrlKey || event.code.startsWith("Control"))
    && (!event.metaKey || event.code.startsWith("Meta"))
    && (!event.shiftKey || event.code.startsWith("Shift"));
}

export function ariaKey({ code, key }) {
  if (code === "Space") return "Space";
  if (key === "+") return "plus";
  if (key === "Dead" || key === "Unidentified") return code;
  return key.length === 1 ? key.toUpperCase() : key;
}

export function keyLabel(binding) {
  const match = MODIFIER.exec(binding.code);
  if (!match) return ariaKey(binding);
  const name = match[1] === "Alt" && /Mac|iPhone|iPad/.test(globalThis.navigator?.platform) ? "Option" : match[1];
  return match[2] + " " + name;
}

const CONTROL = "input, textarea, select, [contenteditable]:not([contenteditable='false']), a[href], summary, button:not(#call, #voice-orb), [role='button']";

/** Attach to the page or its picture-in-picture window. Each window tracks its own physical key presses. */
export function bindVoiceKeys(win, { getCall, preferences, beginTalking, endTalking, setMuted }) {
  const doc = win.document;
  const down = new Set();
  let press = null;

  function finish(commit) {
    const active = press;
    press = null;
    if (!active) return;
    clearTimeout(active.timer);
    if (active.call !== getCall() || active.gesture !== active.call.mic.gesture) return;
    if (active.action === "hold") {
      if (active.heldAt !== undefined && active.heldAt === active.call.mic.heldAt && active.call.mic.held) endTalking(commit);
    } else if (commit && active.onRelease) {
      activate(active);
    }
  }

  function activate(active) {
    const call = active.call;
    if (active.gesture !== call.mic.gesture || call.mic.switching || call !== getCall() || call.link !== "live" || preferences() !== active.settings
      || call.mic.ptt !== (active.action !== "mute")) return;
    if (active.action === "mute") setMuted(!call.mic.userMuted);
    else if (active.action === "tap" && call.mic.held) endTalking(true);
    else if (beginTalking({ awaitSoloRelease: active.action === "hold" && MODIFIER.test(active.code) })) {
      active.heldAt = call.mic.heldAt;
    }
  }

  // Track chords before a focused control (including the recorder) can consume the event.
  function trackKey(event) {
    down.add(event.code);
    if (press && event.code !== press.code && MODIFIER.test(press.code)) finish(false);
  }

  function keydown(event) {
    const { code } = event;
    if (event.repeat || press) {
      if (press?.code === code && !MODIFIER.test(code)) event.preventDefault();
      return;
    }
    const call = getCall();
    if (call?.link !== "live" || call.mic.switching || event.defaultPrevented || event.isComposing || down.size !== 1
      || !soloKey(event) || event.target.closest?.(CONTROL)) return;
    const settings = preferences();
    const binding = call.mic.ptt ? settings.talk : settings.mute;
    if (code !== binding.code) return;
    const action = call.mic.ptt ? settings.mode : "mute";
    const modifier = MODIFIER.test(code);
    const active = press = { code, call, gesture: call.mic.gesture, action, settings, onRelease: modifier && action !== "hold" };
    if (!modifier) event.preventDefault();
    // Give a modifier chord time to form before interrupting a reply. A later chord discards the held audio.
    if (modifier && action === "hold") active.timer = setTimeout(() => activate(active), 180);
    else if (!active.onRelease) activate(active);
  }

  function keyup(event) {
    // macOS can omit the keyup for a letter typed with Command.
    if (event.code === "MetaLeft" || event.code === "MetaRight") down.clear();
    else down.delete(event.code);
    if (!press || event.code !== press.code) return;
    event.preventDefault();
    finish(true);
  }

  function blur() {
    down.clear();
    finish(false);
    // A pointer or a tap can also own the open microphone when this window loses focus.
    if (getCall()?.mic.held) endTalking(false);
  }

  doc.addEventListener("keydown", trackKey, true);
  doc.addEventListener("keydown", keydown);
  doc.addEventListener("keyup", keyup, true);
  win.addEventListener("blur", blur);
  return () => {
    finish(false);
    doc.removeEventListener("keydown", trackKey, true);
    doc.removeEventListener("keydown", keydown);
    doc.removeEventListener("keyup", keyup, true);
    win.removeEventListener("blur", blur);
  };
}
