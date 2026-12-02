import { access, signedInAs } from "./auth.js";
import { effectiveOptions, LIVE_MODEL } from "./live/live-session.js";
import { chatMemory } from "./store.js";
import { currentCall } from "./live/transport.js";

import { DEFAULT_SHORTCUTS, keyLabel, loadShortcuts, recordableKey, saveShortcuts, soloKey } from "./live/shortcuts.js";

const VOICES = {
  marin: "Marin (warm)", cedar: "Cedar (deep)", alloy: "Alloy", ash: "Ash", ballad: "Ballad",
  coral: "Coral", echo: "Echo", sage: "Sage", shimmer: "Shimmer", verse: "Verse",
};
const LANGUAGES = { auto: "Auto", English: "English", "中文": "中文", "Bahasa Melayu": "Bahasa Melayu", "தமிழ்": "தமிழ்" };
export const TIERS = { Fast: "gpt-realtime-2.1-mini", Best: "gpt-realtime-2.1" };

const voiceControl = document.querySelector("#voice-control");
const voicePill = document.querySelector("#voice-pill");
const voiceMenu = document.querySelector("#voice-menu");
const voiceSearch = document.querySelector("#voice-search");
const voiceName = document.querySelector("#voice-name");
const voiceTier = document.querySelector("#voice-tier");
const voiceBackdrop = voiceControl.querySelector(".voice-backdrop");
const voiceOptions = document.querySelector("#voice-options");
const allowInterrupt = document.querySelector("#allow-interrupt");
const cues = document.querySelector("#cues");
const voiceHint = document.querySelector("#voice-hint");
const voiceSheet = matchMedia("(max-width: 699px)");

/** The live call's reaction to a change, which app.js registers at boot, so settings never import the call. */
const hooks = {};
let liveBeta;
export function connectSettings({ changed, shortcutsChanged }) {
  Object.assign(hooks, { changed, shortcutsChanged });
  voiceShortcuts = shortcutsForHost();
  if (!access.voiceRelay) setupGestures();
  if (signedInAs === "owner" && access.liveBeta === true && !access.voiceRelay) {
    const label = document.createElement("label");
    label.className = "interrupt-setting";
    liveBeta = document.createElement("input");
    liveBeta.type = "checkbox";
    liveBeta.id = "live-beta";
    try { liveBeta.checked = localStorage.getItem("sidekick.liveBeta") === "true"; } catch {}
    label.append(liveBeta, " Live (beta)");
    voiceMenu.querySelector(".voice-settings").after(label);
    liveBeta.addEventListener("change", () => {
      try { localStorage.setItem("sidekick.liveBeta", String(liveBeta.checked)); } catch {}
      hooks.changed();
    });
  }
}
function changed() {
  renderVoicePill();
  hooks.changed?.();
}

try {
  allowInterrupt.checked = localStorage.getItem("sidekick.allowInterrupt") === "true";
  cues.checked = localStorage.getItem("sidekick.cues") === "true";
} catch {}

/** Earcons and vibration on connect, talk and end: off unless chosen. */
export function cuesEnabled() {
  return cues.checked;
}
cues.addEventListener("change", () => {
  try { localStorage.setItem("sidekick.cues", String(cues.checked)); } catch {}
});

function setupVoiceOptions(container, preference, options, fallback, display = (value) => options[value]) {
  const key = "sidekick." + preference;
  let selected = fallback;
  try {
    const saved = localStorage.getItem(key);
    if (Object.hasOwn(options, saved)) selected = saved;
  } catch {}
  for (const value of Object.keys(options)) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = display(value);
    button.setAttribute("aria-pressed", String(value === selected));
    button.addEventListener("click", () => {
      container.querySelector("[aria-pressed=true]").setAttribute("aria-pressed", "false");
      button.setAttribute("aria-pressed", "true");
      selected = value;
      try { localStorage.setItem(key, value); } catch {}
      changed();
    });
    container.append(button);
  }
  return () => selected;
}

export const selectedVoice = setupVoiceOptions(voiceOptions, "voice", VOICES, "marin");
export const selectedLanguage = setupVoiceOptions(document.querySelector("#language-options"), "language", LANGUAGES, "auto");
export const selectedTier = setupVoiceOptions(document.querySelector("#tier-options"), "tier2", TIERS, "Best", (tier) => tier);
export const selectedPace = setupVoiceOptions(document.querySelector("#pace-options"), "pace", {
  "0.85": "Relaxed (0.85)", "1": "Normal (1.0)",
}, "0.85");
let talkMode = "handsFree";
try { if (localStorage.getItem("sidekick.talkMode") === "pushToTalk") talkMode = "pushToTalk"; } catch {}
const talkGroups = new Set();
export function attachTalkMode(group, talkControl, signal) {
  const buttons = [];
  talkGroups.add(buttons);
  signal?.addEventListener("abort", () => talkGroups.delete(buttons), { once: true });
  for (const [value, label] of [["handsFree", "Hands-free"], ["pushToTalk", "Push to talk"]]) {
    const button = group.ownerDocument.createElement("button");
    button.type = "button";
    button.value = value;
    button.textContent = label;
    button.setAttribute("aria-pressed", String(value === talkMode));
    button.addEventListener("click", event => {
      if (event.detail > 0) talkControl?.focus({ preventScroll: true });
      if (talkMode === value) return;
      talkMode = value;
      for (const group of talkGroups) {
        for (const option of group) option.setAttribute("aria-pressed", String(option.value === value));
      }
      try { localStorage.setItem("sidekick.talkMode", value); } catch {}
      changed();
    }, { signal });
    buttons.push(button);
    group.append(button);
  }
}
attachTalkMode(document.querySelector("#talk-options"), document.querySelector("#call"));
attachTalkMode(document.querySelector("#settings-talk-mode"));
allowInterrupt.addEventListener("change", () => {
  try { localStorage.setItem("sidekick.allowInterrupt", String(allowInterrupt.checked)); } catch {}
  changed();
});

let savedShortcuts = loadShortcuts();
export let voiceShortcuts = savedShortcuts;
function shortcutsForHost() {
  return access.voiceRelay ? Object.freeze({ ...savedShortcuts, mode: "hold" }) : savedShortcuts;
}

function setShortcut(name, value) {
  savedShortcuts = { ...savedShortcuts, [name]: value };
  voiceShortcuts = shortcutsForHost();
  saveShortcuts(savedShortcuts);
  hooks.shortcutsChanged?.();
}

function setupRecorder(name) {
  const button = document.querySelector("#" + name + "-key");
  const reset = document.querySelector("#" + name + "-key-reset");
  let recording = false;
  const down = new Set();
  let candidate = null;
  function finish() {
    recording = false;
    down.clear();
    candidate = null;
    button.textContent = keyLabel(voiceShortcuts[name]);
  }
  button.addEventListener("click", () => {
    button.focus();
    recording = true;
    button.textContent = "Press a key…";
  });
  button.addEventListener("keydown", event => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") return finish();
    if (event.repeat) return;
    down.add(event.code);
    candidate = down.size === 1 && recordableKey(event.code) && soloKey(event)
      ? { code: event.code, key: event.key } : null;
  });
  button.addEventListener("keyup", event => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    down.delete(event.code);
    if (candidate?.code !== event.code) return;
    setShortcut(name, candidate);
    finish();
  });
  button.addEventListener("blur", finish);
  window.addEventListener("blur", finish);
  reset.addEventListener("click", () => {
    setShortcut(name, DEFAULT_SHORTCUTS[name]);
    finish();
  });
  finish();
}
setupRecorder("talk");
setupRecorder("mute");

function setupGestures() {
  const gestures = document.querySelectorAll("#gesture-options button");
  function showGesture() {
    for (const button of gestures) button.setAttribute("aria-pressed", String(button.value === voiceShortcuts.mode));
  }
  for (const button of gestures) {
    button.addEventListener("click", () => {
      if (voiceShortcuts.mode !== button.value) setShortcut("mode", button.value);
      showGesture();
    });
  }
  showGesture();
  document.querySelector("#gesture-label").hidden = false;
  document.querySelector("#gesture-options").hidden = false;
}

/** Every option a voice call is started (or reconnected) with, as selected now. */
export function selectedOptions(visual = false) {
  return effectiveOptions({
    ...(chatMemory?.enabled ? { chatMemory: true } : {}),
    voice: selectedVoice(),
    model: TIERS[selectedTier()],
    language: selectedLanguage(),
    speed: Number(selectedPace()),
    mic: matchMedia("(pointer: coarse)").matches ? "near" : "far",
    pushToTalk: talkMode === "pushToTalk",
    allowInterrupt: allowInterrupt.checked,
  }, liveBeta?.checked && signedInAs === "owner" && access.liveBeta === true && !access.voiceRelay, visual);
}

/** The pill shows the live call's voice and tier (what the session really runs), or the selection when no call is live. */
export function renderVoicePill() {
  const live = currentCall?.options;
  const voice = live?.voice ?? selectedVoice();
  const tier = live ? Object.keys(TIERS).find((name) => TIERS[name] === live.model) ?? selectedTier() : selectedTier();
  voiceName.textContent = (VOICES[voice] ?? voice).split(" ")[0];
  voiceTier.textContent = "· " + (live?.model === LIVE_MODEL ? "Live" : tier);
  voiceHint.hidden = !currentCall?.relinkWanted;
}
renderVoicePill();

/** On a phone the menu is a modal sheet: Tab stays inside it, and Escape or the backdrop returns focus to the pill. */
function toggleVoiceMenu(open, restoreFocus = true) {
  if (open === !voiceMenu.hidden) return;
  voiceMenu.hidden = voiceBackdrop.hidden = !open;
  voiceMenu.setAttribute("aria-modal", String(open && voiceSheet.matches));
  voicePill.setAttribute("aria-expanded", String(open));
  if (open) {
    (voiceSheet.matches ? voiceMenu : voiceSearch).focus();
    if (!voiceSheet.matches) voiceMenu.scrollIntoView({ block: "nearest" });
  } else if (restoreFocus) voicePill.focus();
}

voicePill.addEventListener("click", () => toggleVoiceMenu(voiceMenu.hidden));
voiceMenu.addEventListener("keydown", (event) => {
  if (event.key !== "Tab" || !voiceSheet.matches) return;
  const stops = [...voiceMenu.querySelectorAll("button, input")].filter((stop) => !stop.disabled && stop.getClientRects().length);
  const [first, last] = [stops[0], stops.at(-1)];
  const edge = event.shiftKey ? [first, voiceMenu].includes(document.activeElement) : document.activeElement === last;
  if (!first || !edge) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
});
voiceSearch.addEventListener("input", () => {
  const query = voiceSearch.value.trim().toLowerCase();
  for (const button of voiceOptions.children) button.hidden = !button.textContent.toLowerCase().includes(query);
});
voiceSearch.addEventListener("keydown", (event) => {
  if (event.key === "Enter") event.preventDefault();
});
document.addEventListener("pointerdown", (event) => {
  if (event.target === voiceBackdrop || !voiceControl.contains(event.target)) toggleVoiceMenu(false, false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !voiceMenu.hidden) toggleVoiceMenu(false);
});
