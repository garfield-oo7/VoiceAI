import { api } from "../auth.js";
import { API, LIBRARY_JPEG_LENGTH } from "../shared.js";
import { camera, captureFrame } from "../camera.js";
import { addMemory, chatMemory, recordTurn, syncMemory } from "../store.js";
import { addTranscript, recentConversation } from "../ui.js";
import { setStatus } from "./stage.js";
import { currentCall } from "./transport.js";

/** Longer than the server's 8 s, so a slow lookup comes back as its error, not as this timeout. */
const LOOKUP_TIMEOUT_MS = 10_000;

/** AbortSignal.any, which Safari before 17.4 and Chrome before 116 lack. */
function anySignal(signals) {
  if (AbortSignal.any) return AbortSignal.any(signals);
  const any = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) any.abort(signal.reason);
    else signal.addEventListener("abort", () => any.abort(signal.reason), { once: true });
  }
  return any.signal;
}

async function saveMemory({ label, caption }) {
  if (typeof label !== "string" || typeof caption !== "string" || !label.trim() || !caption.trim()) {
    return { error: "A label and caption are required" };
  }
  const photo = captureFrame(LIBRARY_JPEG_LENGTH);
  if (!photo) return { error: "Camera view unavailable" };
  const memory = {
    label: label.trim(),
    caption: caption.trim(),
    image: photo,
    time: new Date().toISOString(),
  };
  const result = await addMemory(memory, camera.source);
  void syncMemory({ ...memory, conversation: recentConversation() });
  if (result.persisted === false) setStatus("Memory added. This browser could not store it.", "error");
  return result;
}

async function makeVoiceBook(call, signal, brief) {
  const conversation = call.conversation;
  const book = conversation.book;
  if (!book?.looked) return { error: "Nothing is attached yet. Ask the user to attach photos, videos or a story with the paperclip button first." };
  // Typed chat checks the confirm chip on the server; voice has none, so refuse a create_book that skipped the summary.
  // After one refusal, any spoken turn lets it through, so a summary in another language never blocks the book.
  const { interview } = call;
  if (!interview.summarized && !(interview.spoken > interview.refusedAt)) {
    interview.refusedAt = interview.spoken;
    return { error: "First say the \"Here's what I'll make\" summary out loud and wait for the user to say yes. Then call create_book." };
  }
  const response = await api(`${API.books}/${encodeURIComponent(book.id)}/make`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ brief }),
    signal,
  });
  const result = await response.json();
  if (!response.ok) return { error: result.error || "Could not start the book." };
  Object.assign(interview, { summarized: false, refusedAt: Infinity });
  if (conversation.book === book) conversation.book = null;
  const text = "Making your book.";
  if (currentCall === call) addTranscript("assistant", text, { book: { id: book.id } });
  recordTurn(conversation, "assistant", text, { book: { id: book.id } });
  return { status: result.status };
}

async function fetchWeather(area, signal) {
  if (typeof area !== "string" || !area.trim()) return { error: "An area is required" };
  const response = await api(API.weather + "?" + new URLSearchParams({ area }), { signal });
  return response.json();
}

async function lookupInfo(turn, signal, query) {
  if (typeof query !== "string" || !query.trim()) return { error: "A query is required" };
  try {
    const response = await api(API.lookup, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query.slice(0, 500) }),
      signal: anySignal([signal, AbortSignal.timeout(LOOKUP_TIMEOUT_MS)]),
    });
    const result = await response.json();
    if (!response.ok || !result.answer) return { error: result.error || "Could not look that up right now." };
    turn.sources = result.sources;
    return { answer: result.answer, sources: result.sources.map(({ title }) => title) };
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    return { error: "The lookup took too long." };
  }
}

/** Run one tool call for `turn`; it stops when the call ends or the turn is superseded. */
export async function runTool(call, turn, item) {
  const signal = anySignal([call.abort.signal, turn.abort.signal]);
  try {
    const args = JSON.parse(item.arguments);
    switch (item.name) {
      case "recall_past_chats": {
        const excerpts = chatMemory?.context(call.conversation.id, args.query)?.excerpts ?? [];
        for (const row of excerpts) call.memorySources.add(row.chatId);
        return { excerpts };
      }
      case "get_weather":
        return await fetchWeather(args.area, signal);
      case "save_memory":
        return await saveMemory(args);
      case "lookup_current_info":
        return await lookupInfo(turn, signal, args.query);
      case "create_book":
        return await makeVoiceBook(call, signal, args);
      default:
        return { error: "Unknown tool" };
    }
  } catch (error) {
    if (!signal.aborted) {
      console.error("Tool failed:", item.name, error);
      setStatus("Could not run " + item.name + ".", "error");
    }
    return { error: "Tool failed" };
  }
}

/** Only the functions advertised to this Live session can execute on its behalf. */
export function runLiveTool(call, task, item) {
  if (!["get_weather", "lookup_current_info"].includes(item.name) &&
      !(item.name === "recall_past_chats" && call.options.chatMemory && chatMemory?.enabled) &&
      !(item.name === "create_book" && call.liveBook && call.liveBook === call.conversation.book?.id)) {
    return { error: "Unknown tool" };
  }
  if (item.name === "create_book") {
    if (!call.interview.confirmed) return { error: "Speak the book summary and wait for the user's confirmation first." };
    call.interview.confirmed = false;
  }
  return runTool(call, task, item);
}
