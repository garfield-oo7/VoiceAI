export const FALLBACK_MODEL = "gpt-realtime-2.1";
const models = new Set([FALLBACK_MODEL, "gpt-realtime-2.1-mini"]);
const voices = new Set(["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"]);
const languages = new Map([
  ["English", "English"],
  ["中文", "Mandarin Chinese"],
  ["Bahasa Melayu", "Bahasa Melayu"],
  ["தமிழ்", "Tamil"],
]);

export function realtimeOptions(input, configuredModel) {
  const { voice, model, language, speed, mic, pushToTalk, allowInterrupt } = input ?? {};
  const requestedModel = model === undefined ? configuredModel?.trim() : model;
  const replyLanguage = languages.get(language);
  return {
    voice: voices.has(voice) ? voice : "marin",
    model: models.has(requestedModel) ? requestedModel : FALLBACK_MODEL,
    speed: typeof speed === "number" && speed >= 0.8 && speed <= 1.2 ? speed : 0.9,
    mic: mic === "near" ? "near_field" : "far_field",
    pushToTalk: pushToTalk === true,
    allowInterrupt: allowInterrupt === true,
    languageInstruction: replyLanguage ? " Always reply in " + replyLanguage + "." : "",
  };
}

export const pacingInstructions = " Speak calmly and at a relaxed pace. Keep replies to one or two short sentences. Answer only what was asked. Don't describe the scene unless asked. After answering, stop and wait for the user. If the user's message is empty or unclear, stay silent or briefly ask them to repeat.";

/** @param {ReturnType<typeof realtimeOptions>} options */
export function realtimeAudio({ voice, speed, mic, pushToTalk, allowInterrupt }) {
  return {
    input: {
      transcription: { model: "gpt-live-transcribe" },
      noise_reduction: { type: mic },
      turn_detection: pushToTalk ? null : {
        type: "semantic_vad",
        eagerness: "low",
        create_response: false,
        interrupt_response: allowInterrupt,
      },
    },
    output: { voice, speed },
  };
}
