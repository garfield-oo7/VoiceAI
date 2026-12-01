import express from "express";
import { mkdir, readFile, rename, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { authRouter, frameToken, guard, ownerOnly, requirePrincipal, resolvePrincipal } from "./auth.js";
import library from "./library.js";
import createRouter from "./create.js";
import lookupRouter from "./lookup.js";
import booksRouter, { makeBook } from "./books.js";
import { clearGuestFolders, stillOpen } from "./guests.js";
import { BRIEF_SCHEMA } from "./book/brief.js";
import { CONTENT_RULE } from "./book/openai.js";
import { getJob } from "./book/store.js";
import { CREATE_JSON_LIMIT } from "../site/lib/create.mjs";
import { LIVE_MODEL, liveOffer } from "../site/lib/live-options.mjs";
import { FALLBACK_MODEL, realtimeAudio, realtimeOptions } from "../site/lib/realtime-options.mjs";
import {
  CHAT_INSTRUCTIONS, CHAT_ROUNDS, INSTRUCTIONS, LOOKUP_TOOL, MEMORY_TOOL, OPENAI_API, TEXT_FALLBACK_MODEL, TEXT_MODEL,
  WEATHER_TOOL, WEB_SEARCH_TOOL, chatInput, chatMessages, readOutput, rejectedModel, voiceInstructions,
} from "../site/lib/assistant.mjs";

const CLIENT_SECRETS_URL = OPENAI_API + "/realtime/client_secrets";
const RESPONSES_URL = OPENAI_API + "/responses";
const FORECAST_URL = "https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast";
const CREATE_BOOK_TOOL = {
  type: "function",
  name: "create_book",
  description: "Start making the user's interactive flip book from the photos, videos or story they attached. Call it only during a book interview, and only after the user said yes to your \"Here's what I'll make\" summary.",
  parameters: BRIEF_SCHEMA,
};
const ASK_TOOL = {
  type: "function",
  name: "ask_question",
  strict: true,
  description: "Ask the user one short book interview question with tappable answers, or show the \"Here's what I'll make\" summary with confirm: true.",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string", description: "One short question, or the two or three sentence summary that ends by asking to confirm." },
      options: { type: "array", items: { type: "string" }, description: "Two to four short answers of at most five words, such as \"Yes\" or \"A scrapbook\". For the summary: \"Make it\" and \"Change something\"." },
      confirm: { type: "boolean", description: "true only for the \"Here's what I'll make\" summary." },
    },
    required: ["question", "options", "confirm"],
    additionalProperties: false,
  },
};
const TOOLS = [WEATHER_TOOL, MEMORY_TOOL, LOOKUP_TOOL, CREATE_BOOK_TOOL];

/** How Sidekick runs the book interview, from the quick look at the uploads. Typed chat uses ask_question; voice asks out loud. */
function interviewInstructions(look, { voice = false } = {}) {
  return [
    " The user attached photos, videos or a story so you can make them an interactive flip book. Interview them briefly before making it.",
    `What the uploads show: ${look.summary}`,
    `Draft brief, your best guesses (null or empty means unknown): ${JSON.stringify(look.draft)}`,
    look.unknowns.length ? `Still unknown, most important first: ${look.unknowns.join("; ")}.` : "Nothing important is unknown.",
    look.questions.length ? `Suggested questions: ${look.questions.join(" | ")}` : "",
    "Ask only about the unknowns, one short question per turn, at most four questions in the whole interview. When you have a guess, confirm it instead of asking a blank question, for example \"This looks like Lost River Gorge, right?\".",
    voice
      ? "Ask out loud and wait for each answer."
      : "Ask every question with ask_question and two to four short answer options. Leave out a \"Just make it\" option; the app always shows one.",
    "When the questions are done, or the user says to just make it, stop asking and summarise the plan in two or three sentences starting \"Here's what I'll make:\". Say whether it is a story or a scrapbook, who it is for, whether you will look up facts on the web, and whether you will add drawn illustrations, then ask them to confirm.",
    voice ? "" : "Show that summary with ask_question, confirm: true and the options \"Make it\" and \"Change something\".",
    "Only after the user says yes to the summary, call create_book with the full brief, filling any gaps with the draft's best guesses and the user's corrections. A scrapbook of a real place or event looks up facts unless the user said no: research is that place or event, as the user corrected it. If they want a change, adjust the plan and summarise again.",
    "If the user asks about the uploads instead, answer from what they show, then offer to carry on with the book.",
    CONTENT_RULE,
  ].filter(Boolean).join(" ");
}

/** The interview for the caller's book that is still a draft with a quick look, or null. */
async function interviewFor(id, principal) {
  const job = await getJob(id, principal);
  return job?.status === "draft" && job.look ? job : null;
}

/** Parse ask_question arguments into the reply the client shows, or null when they are unusable. */
function askReply(args) {
  const question = clean(args?.question, 600);
  const options = Array.isArray(args?.options)
    ? [...new Set(args.options.map((option) => clean(option, 60)).filter(Boolean))].slice(0, 4)
    : [];
  return question ? { text: question, options, confirm: args.confirm === true } : null;
}

const app = express();
const port = Number(process.env.PORT || 3000);
let latestFrame = null;

// Public routes first, then requirePrincipal in front of every other route.
app.set("trust proxy", "loopback");
app.use(guard);
app.use(resolvePrincipal);
app.use("/api/auth", authRouter);
app.post("/frame", frameToken, express.raw({ type: "image/jpeg", limit: "5mb" }), (req, res) => {
  if (!req.is("image/jpeg")) {
    return res.status(415).json({ error: "Content-Type must be image/jpeg" });
  }
  if (!Buffer.isBuffer(req.body) || !req.body.length) {
    return res.status(400).json({ error: "JPEG body required" });
  }
  latestFrame = { bytes: req.body, receivedAt: Date.now() };
  res.json({ ok: true, bytes: latestFrame.bytes.length });
});

app.use(express.static(fileURLToPath(new URL("../web/", import.meta.url))));
// The Library holds only what was shared to it, so anyone may look; posting needs a principal (see library.js).
app.use("/library", library);
app.use(requirePrincipal);

async function mintClientSecret(model, apiKey, options, env) {
  const response = await fetch(CLIENT_SECRETS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      session: {
        type: "realtime",
        model,
        instructions: voiceInstructions(options),
        output_modalities: ["audio"],
        audio: realtimeAudio(options),
        tools: TOOLS,
        tool_choice: "auto",
      },
    }),
    signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(env.signal ? [env.signal] : [])]),
  });
  return { ok: response.ok, status: response.status, body: await response.json() };
}

/** OpenAI refused a guest's own key: the page asks for it again. */
function keyRejected(res) {
  res.status(401).json({ error: "OpenAI didn't accept your key. Sign in again with a working key.", code: "key_rejected" });
}

app.post("/session", express.json(), stillOpen, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { env } = req.principal;
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    return res.status(503).json({ error: "OPENAI_API_KEY not set" });
  }

  if (req.body?.kind === "live") {
    if (req.principal.kind !== "owner") return res.status(403).json({ error: "Live requires an owner session." });
    const body = req.body;
    if (body.liveBeta !== true || body.pushToTalk !== false || typeof body.sdp !== "string" ||
        !body.sdp.startsWith("v=0") || body.sdp.length > 16000) {
      return res.status(400).json({ error: "Invalid Live offer." });
    }
    try {
      const book = body.bookId && await interviewFor(body.bookId, req.principal);
      const interview = book && { instructions: interviewInstructions(book.look, { voice: true }), tool: CREATE_BOOK_TOOL };
      const response = await fetch(OPENAI_API + "/live/sessions", {
        method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(liveOffer(body, interview)), signal: AbortSignal.timeout(15000),
      });
      const answer = await response.json();
      if (response.ok && typeof answer.session?.id === "string" && answer.session.id &&
          answer.transport?.type === "webrtc" && typeof answer.transport.sdp === "string" && answer.transport.sdp.startsWith("v=0")) {
        return res.json({ kind: "live", model: LIVE_MODEL, call: answer.session.id, sdp: answer.transport.sdp });
      }
      console.warn("Live session request failed.", response.status, answer.error?.code);
    } catch (error) {
      console.warn("Live session request failed.", error.name);
    }
    return res.status(502).json({ error: "Could not start Live. Try again or turn off Live (beta)." });
  }

  const options = realtimeOptions(req.body, env.OPENAI_REALTIME_MODEL);
  let { model } = options;
  try {
    let result = await mintClientSecret(model, apiKey, options, env);
    if (!result.ok && model !== FALLBACK_MODEL && rejectedModel(result)) {
      model = FALLBACK_MODEL;
      result = await mintClientSecret(model, apiKey, options, env);
    }
    if (result.ok && typeof result.body.value === "string" && result.body.value) {
      // Seconds the secret stays usable, on the server's clock, so a page can mint one before the user taps Start.
      const { expires_at: expiresAt } = result.body;
      const expiresIn = Number.isFinite(expiresAt) ? Math.floor(expiresAt - Date.now() / 1000) : undefined;
      return res.json({ value: result.body.value, model, expiresIn });
    }
    console.error("Realtime client secret request failed.", result.status, result.body.error?.code);
    if (result.status === 401 && req.principal.kind === "guest") return keyRejected(res);
  } catch (error) {
    console.error("Realtime client secret request failed.", error.name);
  }
  res.status(502).json({ error: "Could not start an OpenAI Realtime session" });
});

/**
 * The session.update for a live call whose pace, language or interrupt mode changed. A session cannot change its voice
 * once it has spoken, or its model at all, so neither is sent; those changes reconnect instead.
 */
app.post("/session/config", express.json(), (req, res) => {
  const options = realtimeOptions(req.body, req.principal.env.OPENAI_REALTIME_MODEL);
  const audio = realtimeAudio(options);
  delete audio.output.voice;
  res.set("Cache-Control", "no-store");
  res.json({ session: { type: "realtime", instructions: voiceInstructions(options), audio } });
});

async function getWeather(area) {
  const requested = typeof area === "string" ? area.trim().toLowerCase() : "";
  const response = await fetch(FORECAST_URL, { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Forecast API returned ${response.status}`);
  const { data } = await response.json();
  const { forecasts, valid_period: validPeriod } = data.items[0];
  const match = requested && (
    forecasts.find(({ area }) => area.toLowerCase() === requested) ??
    forecasts.find(({ area }) => area.toLowerCase().includes(requested))
  );
  const { area: forecastArea, forecast } = match || forecasts.find(({ area }) => area === "City") || forecasts[0];
  const result = { area: forecastArea, forecast, valid: validPeriod.text, matched: Boolean(match) };
  if (!match) {
    result.hint = `Available areas: ${forecasts.map(({ area }) => area).join(", ")}.`;
  }
  return result;
}

app.get("/weather", async (req, res) => {
  try {
    res.json(await getWeather(req.query.area));
  } catch (error) {
    console.error("Forecast request failed.", error.message);
    const timedOut = error.name === "TimeoutError";
    res.status(timedOut ? 504 : 502).json({ error: timedOut ? "Weather request timed out" : "Weather forecast unavailable" });
  }
});

async function requestText(model, apiKey, instructions, input, tools, toolChoice, signal) {
  const response = await fetch(RESPONSES_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model, instructions, input, tools, store: false, include: ["reasoning.encrypted_content"],
      tool_choice: toolChoice, parallel_tool_calls: false,
    }),
    signal,
  });
  return { ok: response.ok, status: response.status, body: await response.json() };
}

async function runChatTool(name, args, { interview, confirmed, principal }) {
  if (!args) return { error: "The arguments were not valid JSON." };
  if (name === WEATHER_TOOL.name) return getWeather(args.area);
  if (name === ASK_TOOL.name) return { error: "Ask one short question, with two to four short options." };
  if (name !== CREATE_BOOK_TOOL.name || !interview) return { error: "Unknown tool" };
  if (!confirmed) return { error: "First show the \"Here's what I'll make\" summary with ask_question and confirm: true, and wait for the user to say yes." };
  try {
    await makeBook(interview.id, args, principal);
  } catch (error) {
    if (error.status >= 400 && error.status < 500) return { error: error.message };
    throw error;
  }
  console.log(`Book ${interview.id} started from chat: ${args.kind}, illustrate ${args.illustrate}.`);
  return { status: "making", book: { id: interview.id } };
}

app.get("/api/chat/interview/:id", async (req, res) => {
  const interview = await interviewFor(req.params.id, req.principal);
  if (!interview) return res.status(404).json({ error: "No book interview for this id." });
  res.set("Cache-Control", "no-store").json({ instructions: interviewInstructions(interview.look, { voice: true }) });
});

app.post("/api/chat", express.json({ limit: "2mb" }), stillOpen, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { book } = req.body ?? {};
  const parsed = chatInput(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { turns, image, language } = parsed;
  if (book !== undefined && typeof book?.id !== "string") {
    return res.status(400).json({ error: "book must be { id }." });
  }
  const { env } = req.principal;
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return res.status(503).json({ error: "OPENAI_API_KEY not set" });

  const options = realtimeOptions({ language });
  const interview = await interviewFor(book?.id, req.principal);
  const instructions = INSTRUCTIONS + options.languageInstruction + CHAT_INSTRUCTIONS + (interview ? interviewInstructions(interview.look) : "");
  const input = chatMessages(turns, image);
  const tools = [WEB_SEARCH_TOOL, WEATHER_TOOL, ...(image ? [MEMORY_TOOL] : []), ...(interview ? [ASK_TOOL, CREATE_BOOK_TOOL] : [])];
  const mode = interview ? { interview: true } : {};
  let made = null;
  const disconnect = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) disconnect.abort();
  });
  const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(60_000), ...(env.signal ? [env.signal] : [])]);
  let model = env.OPENAI_TEXT_MODEL?.trim() || TEXT_MODEL;
  try {
    let result;
    for (let round = 0; round < CHAT_ROUNDS; round++) {
      const toolChoice = round < CHAT_ROUNDS - 1 ? "auto" : "none";
      result = await requestText(model, apiKey, instructions, input, tools, toolChoice, signal);
      if (round === 0 && !result.ok && model === TEXT_MODEL && rejectedModel(result)) {
        model = TEXT_FALLBACK_MODEL;
        result = await requestText(model, apiKey, instructions, input, tools, toolChoice, signal);
      }
      const calls = result.ok && result.body.status === "completed"
        ? result.body.output.filter(({ type }) => type === "function_call")
        : [];
      if (!calls.length) break;
      input.push(...result.body.output);
      for (const call of calls) {
        let args = null;
        try {
          args = JSON.parse(call.arguments);
        } catch {}
        if (call.name === MEMORY_TOOL.name && image && args) {
          const memory = { label: clean(args.label, 120), caption: clean(args.caption, 400), time: new Date().toISOString() };
          signal.throwIfAborted();
          // A guest's memories stay in their tab; only the owner's go to the trip folder.
          if (req.principal.kind === "owner") await queueMemory({ ...memory, image, conversation: turns });
          return res.json({ text: `Saved “${memory.label}” to your scrapbook.`, sources: [], memory });
        }
        if (interview && !made && call.name === ASK_TOOL.name) {
          const reply = askReply(args);
          if (reply) return res.json({ ...reply, sources: [], ...mode });
        }
        let output;
        try {
          output = made && call.name !== WEATHER_TOOL.name
            ? { error: "The book is already being made. Tell the user in one short sentence." }
            : await runChatTool(call.name, args, { interview, confirmed: turns.at(-2)?.confirm === true, principal: req.principal });
        } catch {
          output = { error: call.name === WEATHER_TOOL.name ? "Weather forecast unavailable" : "Tool failed" };
        }
        if (output.book) made = output.book;
        input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(output) });
      }
    }
    const { text, sources } = readOutput(result.body.output);
    if (made) return res.json({ text: text || "Making your book now.", sources, book: made });
    if (result.ok && result.body.status === "completed" && text) return res.json({ text, sources, ...mode });
    console.error("OpenAI chat request failed.", result.status, result.body.error?.code);
    if (result.status === 401 && req.principal.kind === "guest") return keyRejected(res);
  } catch (error) {
    if (disconnect.signal.aborted) return;
    if (made) return res.json({ text: "Making your book now.", sources: [], book: made });
    console.error("OpenAI chat request failed.", error.name);
    if (error.name === "TimeoutError") return res.status(504).json({ error: "Sidekick took too long to reply. Try again." });
  }
  return res.status(502).json({ error: "Sidekick could not reply. Try again." });
});

app.get("/frame.jpg", ownerOnly, (_req, res) => {
  res.set("Cache-Control", "no-store");
  if (!latestFrame) return res.status(404).json({ error: "No camera frame yet" });
  res.type("image/jpeg").end(latestFrame.bytes);
});

app.get("/frame/status", ownerOnly, (_req, res) => {
  res.set("Cache-Control", "no-store").json({
    hasFrame: latestFrame !== null,
    ageMs: latestFrame ? Date.now() - latestFrame.receivedAt : null,
  });
});

app.use("/api/lookup", lookupRouter);
app.use("/api/books", booksRouter);
app.use("/api/create", express.json({ limit: CREATE_JSON_LIMIT }), stillOpen, createRouter);

// Scrapbook sync: every saved memory lands in TRIP_DIR as a JPEG plus an entry in
// trip_log.json, ready for the ElevenLabs recap pipeline (travel-recap/recap.py).
const TRIP_DIR = path.resolve(process.env.SIDEKICK_TRIP_DIR || fileURLToPath(new URL("../trip/", import.meta.url)));
const TRIP_LOG = path.join(TRIP_DIR, "trip_log.json");
let tripWrite = Promise.resolve();

async function readTripLog() {
  try {
    const log = JSON.parse(await readFile(TRIP_LOG, "utf8"));
    if (Array.isArray(log?.moments)) return log;
  } catch {}
  return { source: "Sidekick", moments: [] };
}

function clean(text, max) {
  return typeof text === "string" ? text.trim().slice(0, max) : "";
}

async function storeMemory(body) {
  const label = clean(body?.label, 120);
  const caption = clean(body?.caption, 400);
  const time = new Date(body?.time);
  const image = typeof body?.image === "string" ? body.image : "";
  if (!label || !caption || Number.isNaN(time.getTime()) || !image.startsWith("data:image/jpeg;base64,")) {
    const error = new Error("label, caption, time and a JPEG data URL are required");
    error.status = 400;
    throw error;
  }
  await mkdir(TRIP_DIR, { recursive: true });
  const log = await readTripLog();
  const existing = log.moments.find((m) => m.time === time.toISOString() && m.label === label);
  if (existing) return { saved: true, file: existing.file, duplicate: true };

  const stamp = time.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "moment";
  const file = `${stamp}-${slug}.jpg`;
  const jpeg = path.join(TRIP_DIR, file);
  await writeFile(jpeg, Buffer.from(image.slice(image.indexOf(",") + 1), "base64"));
  await utimes(jpeg, time, time); // recap.py orders scenes by capture time

  const conversation = Array.isArray(body?.conversation)
    ? body.conversation.slice(-6).map((t) => ({
        role: t?.role === "user" ? "traveller" : "guide",
        text: clean(t?.text, 400),
      })).filter((t) => t.text)
    : [];
  log.moments.push({ file, label, caption, time: time.toISOString(), conversation });
  log.moments.sort((a, b) => a.time.localeCompare(b.time));
  await writeFile(`${TRIP_LOG}.tmp`, JSON.stringify(log, null, 2));
  await rename(`${TRIP_LOG}.tmp`, TRIP_LOG);
  return { saved: true, file };
}

function queueMemory(body) {
  const job = tripWrite.then(() => storeMemory(body));
  tripWrite = job.catch(() => {});
  return job;
}

app.post("/memories", ownerOnly, express.json({ limit: "8mb" }), async (req, res, next) => {
  try {
    res.json(await queueMemory(req.body));
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: req.path === "/api/chat" ? "Chat request is too large." : "JPEG must be at most 5 MB" });
  }
  const status = error.status ?? 500;
  if (error.code === "session_gone") return res.set("Cache-Control", "no-store").status(401).json({ error: error.message, code: error.code });
  res.status(status).json({ error: status < 500 ? "Invalid request" : "Server error" });
});

await clearGuestFolders();
app.listen(port, "0.0.0.0", () => {
  console.log(`Sidekick is listening on http://0.0.0.0:${port}`);
});
