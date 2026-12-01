import { CHAT_TURNS, INSTRUCTIONS, LOOKUP_TOOL, TEXT_MODEL, WEATHER_TOOL } from "./assistant.mjs";
import { realtimeOptions } from "./realtime-options.mjs";

export const LIVE_MODEL = "gpt-live-1.1";

// Keep the newest text under the input budget even for scripts with many tokens per word.
export function liveHistory(history, bytes = 7200) {
  const messages = [];
  for (const row of (Array.isArray(history) ? history : []).slice(-CHAT_TURNS).reverse()) {
    if (!["user", "assistant"].includes(row?.role) || typeof row.text !== "string" || !row.text.trim()) continue;
    const chars = [];
    for (const char of row.text.trim()) {
      const size = Buffer.byteLength(char);
      if (size > bytes) break;
      chars.push(char);
      bytes -= size;
    }
    if (chars.length) messages.unshift({
      type: "message", role: row.role,
      content: [{ type: row.role === "user" ? "input_text" : "output_text", text: chars.join("") }],
    });
    if (bytes < 4) break;
  }
  return messages;
}

export function liveOffer(body, interview, memory) {
  const { voice, languageInstruction, speed } = realtimeOptions(body);
  const memoryInput = memory ? liveHistory([{ role: memory.role, text: memory.content }]) : [];
  const memoryBytes = Buffer.byteLength(memoryInput[0]?.content[0].text ?? "");
  const input = liveHistory(body.history, 7200 - memoryBytes);
  if (!input.length && body.greeting === true) input.push({
    type: "message", role: "developer", content: [{ type: "input_text", text: "Greet the user briefly and ask what they would like to talk about." }],
  });
  input.unshift(...memoryInput);
  const backend = "Use get_weather for Singapore two-hour forecasts and lookup_current_info for changeable facts. Return a short answer and report tool errors honestly.";
  return {
    session: {
      model: LIVE_MODEL, store: false, audio: { output: { voice } }, input,
      instructions: [INSTRUCTIONS, "Delegate Singapore weather and current facts. Answer briefly from the result.",
        speed < 1 ? "Speak at a relaxed pace." : "Speak at a normal pace.", languageInstruction, interview?.instructions].filter(Boolean).join(" "),
      delegation: { type: "responses", responses: {
        model: TEXT_MODEL, reasoning: { effort: "low" },
        instructions: [backend, languageInstruction, interview?.instructions].filter(Boolean).join(" "),
        tools: [WEATHER_TOOL, LOOKUP_TOOL, ...(interview ? [interview.tool] : [])],
      } },
    },
    transport: { type: "webrtc", sdp: body.sdp },
  };
}
