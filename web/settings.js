import { currentCall } from "./live/transport.js";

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
export const allowInterrupt = document.querySelector("#allow-interrupt");
const voiceHint = document.querySelector("#voice-hint");
const voiceSheet = matchMedia("(max-width: 699px)");

/** The live call's reaction to a change, which app.js registers at boot, so settings never import the call. */
const hooks = {};
export function connectSettings({ changed }) {
  Object.assign(hooks, { changed });
}
function changed() {
  renderVoicePill();
  hooks.changed?.();
}

try {
  allowInterrupt.checked = localStorage.getItem("sidekick.allowInterrupt") === "true";
} catch {}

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
export const selectedTalkMode = setupVoiceOptions(document.querySelector("#talk-options"), "talkMode", {
  handsFree: "Hands-free", pushToTalk: "Push to talk",
}, "handsFree");
allowInterrupt.addEventListener("change", () => {
  try { localStorage.setItem("sidekick.allowInterrupt", String(allowInterrupt.checked)); } catch {}
  changed();
});

/** Every option a voice call is started (or reconnected) with, as selected now. */
export function selectedOptions() {
  return {
    voice: selectedVoice(),
    model: TIERS[selectedTier()],
    language: selectedLanguage(),
    speed: Number(selectedPace()),
    mic: matchMedia("(pointer: coarse)").matches ? "near" : "far",
    pushToTalk: selectedTalkMode() === "pushToTalk",
    allowInterrupt: allowInterrupt.checked,
  };
}

/** The pill shows the live call's voice and tier (what the session really runs), or the selection when no call is live. */
export function renderVoicePill() {
  const live = currentCall?.options;
  const voice = live?.voice ?? selectedVoice();
  const tier = live ? Object.keys(TIERS).find((name) => TIERS[name] === live.model) ?? selectedTier() : selectedTier();
  voiceName.textContent = (VOICES[voice] ?? voice).split(" ")[0];
  voiceTier.textContent = "· " + tier;
  voiceHint.hidden = !currentCall?.relinkWanted;
}
renderVoicePill();

function toggleVoiceMenu(open, restoreFocus = true) {
  if (open === !voiceMenu.hidden) return;
  voiceMenu.hidden = voiceBackdrop.hidden = !open;
  voicePill.setAttribute("aria-expanded", String(open));
  if (open) (voiceSheet.matches ? voiceMenu : voiceSearch).focus();
  else if (restoreFocus) voicePill.focus();
}

voicePill.addEventListener("click", () => toggleVoiceMenu(voiceMenu.hidden));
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
