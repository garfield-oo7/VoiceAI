import { z } from "zod";
import {
  CHAT_INSTRUCTIONS, CHAT_ROUNDS, INSTRUCTIONS, LOOKUP_CONTEXT_LENGTH, LOOKUP_QUERY_LENGTH, LOOKUP_TOOL, MEMORY_TOOL,
  OPENAI_API, TEXT_FALLBACK_MODEL, TEXT_MODEL, WEATHER_TOOL, WEB_SEARCH_TOOL, chatInput, chatMessages, lookup, readOutput,
  rejectedModel, voiceInstructions,
} from "../lib/assistant.mjs";
import { FALLBACK_MODEL, realtimeAudio, realtimeOptions } from "../lib/realtime-options.mjs";
import {
  LIMITS, NOTICE, SIGN_IN, SIGN_OUT, lacks, pause, refusal, release, reserve, spendLimitReached, visitor, weekState,
} from "./open-week";

const FORECAST_URL = "https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast";
const VOICE_TOOLS = [WEATHER_TOOL, MEMORY_TOOL, LOOKUP_TOOL];
const CHAT_BODY_LIMIT = 2_000_000;
const LOOKUP_BODY_LIMIT = 16_000;
/** What the Site leaves out of the app: books and attachments, Create, the XIAO camera, and the shared Library. */
const HIDDEN = ["attach", "create", "xiao", "library"];
const noStore = { "Cache-Control": "no-store" };

type OpenAIResult = { ok: boolean; status: number; body: { error?: { code?: string } } & Record<string, unknown> };

/** The OpenAI API: api.openai.com, or in a local preview OPENAI_BASE_URL (a stand-in for testing failures). */
function openai(env: Cloudflare.Env) {
  return (import.meta.env.DEV && env.OPENAI_BASE_URL?.trim()) || OPENAI_API;
}

function apiKey(env: Cloudflare.Env) {
  return env.OPENAI_API_KEY?.trim() || null;
}

async function postOpenAI(env: Cloudflare.Env, path: string, payload: unknown, signal: AbortSignal): Promise<OpenAIResult> {
  const response = await fetch(openai(env) + path, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey(env)}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  return { ok: response.ok, status: response.status, body: await response.json() };
}

/** The request's JSON body, read up to `limit` bytes: the value, or the error response to send. */
async function readJson(request: Request, limit: number): Promise<{ value: unknown } | Response> {
  const tooLarge = () => Response.json({ error: "The request is too large." }, { status: 413 });
  if (Number(request.headers.get("Content-Length")) > limit) return tooLarge();
  const reader = request.body?.getReader();
  if (!reader) return { value: null };
  const decoder = new TextDecoder();
  let size = 0;
  let json = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return tooLarge();
    }
    json += decoder.decode(value, { stream: true });
  }
  try {
    return { value: JSON.parse(json + decoder.decode()) };
  } catch {
    return Response.json({ error: "Invalid JSON." }, { status: 400 });
  }
}

/** OpenAI answered that the project's spend limit is reached: pause the week and say so. */
async function paused(env: Cloudflare.Env) {
  await pause(env);
  return refusal("paused");
}

/** Who this visitor is and what the page may show: a sign-in link, the app, or the notice that the week is over. */
export async function me(request: Request, env: Cloudflare.Env) {
  const user = visitor(request);
  const state = await weekState(env).catch((error) => {
    console.error("Could not read the open week's state", error instanceof Error ? error.message : "Unknown error");
    return "unavailable" as const;
  });
  if (state === "unavailable") {
    return Response.json({ kind: null, closed: "Sidekick is unavailable right now. Please try again later." }, { headers: noStore });
  }
  const body = state !== "open"
    ? { kind: user ? "visitor" : null, closed: NOTICE[state] }
    : user
      ? { kind: "visitor", signOut: SIGN_OUT, hide: HIDDEN }
      : { kind: null, signIn: SIGN_IN };
  return Response.json(body, { headers: noStore });
}

async function mintClientSecret(env: Cloudflare.Env, model: string, options: ReturnType<typeof realtimeOptions>) {
  return postOpenAI(env, "/realtime/client_secrets", {
    session: {
      type: "realtime",
      model,
      instructions: voiceInstructions(options),
      output_modalities: ["audio"],
      audio: realtimeAudio(options),
      tools: VOICE_TOOLS,
      tool_choice: "auto",
    },
  }, AbortSignal.timeout(12_000));
}

/**
 * A voice session for the page, while the visitor has voice time left. It asks the page to report in every
 * `heartbeat` seconds while the call is live; those reports are what count the minutes.
 */
export async function startSession(request: Request, env: Cloudflare.Env, user: string) {
  if (!apiKey(env)) return Response.json({ error: "OPENAI_API_KEY not set" }, { status: 503, headers: noStore });
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  const noVoice = await lacks(env, user, "voiceSeconds");
  if (noVoice) return noVoice;
  const started = await reserve(env, user, "sessions", 1);
  if (started instanceof Response) return started;

  const options = realtimeOptions(read.value, env.OPENAI_REALTIME_MODEL);
  let { model } = options;
  try {
    let result = await mintClientSecret(env, model, options);
    if (!result.ok && model !== FALLBACK_MODEL && rejectedModel(result)) {
      model = FALLBACK_MODEL;
      result = await mintClientSecret(env, model, options);
    }
    const { value, expires_at: expiresAt } = result.body;
    if (result.ok && typeof value === "string" && value) {
      // Seconds the secret stays usable, on the server's clock, so a page can mint one before the user taps Start.
      const expiresIn = typeof expiresAt === "number" ? Math.floor(expiresAt - Date.now() / 1000) : undefined;
      return Response.json({ value, model, expiresIn, heartbeat: LIMITS.heartbeatSeconds }, { headers: noStore });
    }
    console.error("Realtime client secret request failed", result.status, result.body.error?.code);
    await release(env, user, "sessions", 1);
    if (spendLimitReached(result.status, result.body.error?.code)) return await paused(env);
  } catch (error) {
    console.error("Realtime client secret request failed", error instanceof Error ? error.name : "UnknownError");
    await release(env, user, "sessions", 1);
  }
  return Response.json({ error: "Could not start an OpenAI Realtime session" }, { status: 502, headers: noStore });
}

/**
 * A live call reporting in: it pays for the time up to its next report, or for what is left of today's voice time.
 * `grantedSeconds` is when the page reports next; a refusal ends the call.
 */
export async function heartbeat(_request: Request, env: Cloudflare.Env, user: string) {
  const granted = await reserve(env, user, "voiceSeconds", LIMITS.heartbeatSeconds, { partial: true });
  if (granted instanceof Response) return granted;
  return Response.json({ grantedSeconds: granted }, { headers: noStore });
}

/**
 * The session.update for a live call whose pace, language or interrupt mode changed. A session cannot change its voice
 * once it has spoken, or its model at all, so neither is sent; those changes reconnect instead.
 */
export async function sessionConfig(request: Request, env: Cloudflare.Env) {
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  const options = realtimeOptions(read.value, env.OPENAI_REALTIME_MODEL);
  const audio = realtimeAudio(options);
  return Response.json(
    { session: { type: "realtime", instructions: voiceInstructions(options), audio: { ...audio, output: { speed: audio.output.speed } } } },
    { headers: noStore },
  );
}

const forecastResponse = z.object({
  data: z.object({
    items: z.array(z.object({
      forecasts: z.array(z.object({ area: z.string(), forecast: z.string() })).nonempty(),
      valid_period: z.object({ text: z.string() }),
    })).nonempty(),
  }),
});

async function forecastFor(area: unknown) {
  const requested = typeof area === "string" ? area.trim().toLowerCase() : "";
  const response = await fetch(FORECAST_URL, { signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error(`Forecast API returned ${response.status}`);
  const { data } = forecastResponse.parse(await response.json());
  const { forecasts, valid_period } = data.items[0];
  const match = requested && (
    forecasts.find(({ area }) => area.toLowerCase() === requested) ??
    forecasts.find(({ area }) => area.toLowerCase().includes(requested))
  );
  const forecast = match || forecasts.find(({ area }) => area === "City") || forecasts[0];
  const hint = match ? undefined : `Available areas: ${forecasts.map(({ area }) => area).join(", ")}.`;
  return { ...forecast, valid: valid_period.text, matched: Boolean(match), hint };
}

export async function getWeather(request: Request) {
  try {
    return Response.json(await forecastFor(new URL(request.url).searchParams.get("area")));
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    return Response.json(
      { error: timedOut ? "Weather request timed out" : "Weather forecast unavailable" },
      { status: timedOut ? 504 : 502 },
    );
  }
}

/** The voice call's web lookup: { answer, sources }. */
export async function lookupRoute(request: Request, env: Cloudflare.Env, user: string) {
  const key = apiKey(env);
  if (!key) return Response.json({ error: "OPENAI_API_KEY not set" }, { status: 503, headers: noStore });
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  const { query, context } = (read.value ?? {}) as { query?: unknown; context?: unknown };
  if (typeof query !== "string" || !query.trim() || query.length > LOOKUP_QUERY_LENGTH) {
    return Response.json({ error: `A query of at most ${LOOKUP_QUERY_LENGTH} characters is required.` }, { status: 400 });
  }
  if (context !== undefined && (typeof context !== "string" || context.length > LOOKUP_CONTEXT_LENGTH)) {
    return Response.json({ error: `The context must be text of at most ${LOOKUP_CONTEXT_LENGTH} characters.` }, { status: 400 });
  }
  const taken = await reserve(env, user, "lookups", 1);
  if (taken instanceof Response) return taken;
  try {
    const answer = await lookup(query.trim(), (context as string | undefined)?.trim() || "", {
      apiKey: key, signal: request.signal, mode: "voice", api: openai(env),
    });
    return Response.json(answer, { headers: noStore });
  } catch (error) {
    await release(env, user, "lookups", 1);
    const failure = error as { name?: string; openai?: { status: number; code?: string } };
    console.error("Lookup failed", failure.name, failure.openai?.status, failure.openai?.code);
    if (failure.openai && spendLimitReached(failure.openai.status, failure.openai.code)) return await paused(env);
    if (failure.name === "TimeoutError") return Response.json({ error: "The lookup took too long." }, { status: 504, headers: noStore });
    return Response.json({ error: "Could not look that up right now." }, { status: 502, headers: noStore });
  }
}

function clean(text: unknown, max: number) {
  return typeof text === "string" ? text.trim().slice(0, max) : "";
}

type ToolCall = { type: "function_call"; name: string; arguments: string; call_id: string };

/** Typed chat with web search and the weather; a camera image can be saved to the visitor's scrapbook. */
export async function chat(request: Request, env: Cloudflare.Env, user: string) {
  const key = apiKey(env);
  if (!key) return Response.json({ error: "OPENAI_API_KEY not set" }, { status: 503, headers: noStore });
  const read = await readJson(request, CHAT_BODY_LIMIT);
  if (read instanceof Response) return read;
  const parsed = chatInput(read.value);
  if (parsed.error) return Response.json({ error: parsed.error }, { status: 400, headers: noStore });
  const { turns, image, language } = parsed;
  const taken = await reserve(env, user, "chats", 1);
  if (taken instanceof Response) return taken;

  const instructions = INSTRUCTIONS + realtimeOptions({ language }).languageInstruction + CHAT_INSTRUCTIONS;
  const input: unknown[] = chatMessages(turns, image);
  const tools = [WEB_SEARCH_TOOL, WEATHER_TOOL, ...(image ? [MEMORY_TOOL] : [])];
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]);
  let model = TEXT_MODEL;
  const ask = (toolChoice: string) => postOpenAI(env, "/responses", {
    model, instructions, input, tools, store: false, include: ["reasoning.encrypted_content"],
    tool_choice: toolChoice, parallel_tool_calls: false,
  }, signal);
  let result: OpenAIResult | null = null;
  try {
    for (let round = 0; round < CHAT_ROUNDS; round++) {
      const toolChoice = round < CHAT_ROUNDS - 1 ? "auto" : "none";
      result = await ask(toolChoice);
      if (round === 0 && !result.ok && model === TEXT_MODEL && rejectedModel(result)) {
        model = TEXT_FALLBACK_MODEL;
        result = await ask(toolChoice);
      }
      const output = (result.body.output ?? []) as { type: string }[];
      const calls = result.ok && result.body.status === "completed"
        ? output.filter((item): item is ToolCall => item.type === "function_call")
        : [];
      if (!calls.length) break;
      input.push(...output);
      for (const call of calls) {
        let args: Record<string, unknown> | null = null;
        try {
          args = JSON.parse(call.arguments);
        } catch {}
        if (call.name === MEMORY_TOOL.name && image && args) {
          const memory = { label: clean(args.label, 120), caption: clean(args.caption, 400), time: new Date().toISOString() };
          return Response.json({ text: `Saved “${memory.label}” to your scrapbook.`, sources: [], memory }, { headers: noStore });
        }
        let output: unknown;
        try {
          output = call.name === WEATHER_TOOL.name && args ? await forecastFor(args.area) : { error: "Unknown tool" };
        } catch {
          output = { error: "Weather forecast unavailable" };
        }
        input.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(output) });
      }
    }
    const { text, sources } = readOutput(result?.body.output as never);
    if (result?.ok && result.body.status === "completed" && text) return Response.json({ text, sources }, { headers: noStore });
    console.error("OpenAI chat request failed", result?.status, result?.body.error?.code);
  } catch (error) {
    console.error("OpenAI chat request failed", error instanceof Error ? error.name : "UnknownError");
    await release(env, user, "chats", 1);
    if (error instanceof Error && error.name === "TimeoutError") {
      return Response.json({ error: "Sidekick took too long to reply. Try again." }, { status: 504, headers: noStore });
    }
    return Response.json({ error: "Sidekick could not reply. Try again." }, { status: 502, headers: noStore });
  }
  await release(env, user, "chats", 1);
  if (result && spendLimitReached(result.status, result.body.error?.code)) return await paused(env);
  return Response.json({ error: "Sidekick could not reply. Try again." }, { status: 502, headers: noStore });
}
