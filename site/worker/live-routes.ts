import { observeCall } from "./call-observer";
import { z } from "zod";
import {
  CHAT_INSTRUCTIONS, CHAT_ROUNDS, INSTRUCTIONS, LOOKUP_CONTEXT_LENGTH, LOOKUP_QUERY_LENGTH, LOOKUP_TOOL, MEMORY_TOOL,
  TEXT_FALLBACK_MODEL, TEXT_MODEL, WEATHER_TOOL, WEB_SEARCH_TOOL, chatInput, chatMessages, lookup, readOutput,
  rejectedModel, voiceInstructions,
} from "../lib/assistant.mjs";
import { FALLBACK_MODEL, realtimeAudio, realtimeOptions } from "../lib/realtime-options.mjs";
import { CALLS, admitCall, hangUp, reportIn, scheduleSweep, type Created } from "./calls";
import { NOTICE, SIGN_IN, SIGN_OUT, pause, refusal, spendLimitReached, visitor, weekState } from "./open-week";
import { NotSent, apiKey, openai, paidFetch } from "./openai";

const FORECAST_URL = "https://api-open.data.gov.sg/v2/real-time/api/two-hr-forecast";
const VOICE_TOOLS = [WEATHER_TOOL, MEMORY_TOOL, LOOKUP_TOOL];
const CHAT_BODY_LIMIT = 2_000_000;
const LOOKUP_BODY_LIMIT = 16_000;
const SDP_LENGTH = 12_000;
/** A typed chat answers in at most this many tokens, and searches the web at most once per round. */
const CHAT_OUTPUT_TOKENS = 2000;
const CHAT_SEARCHES = CHAT_ROUNDS - 1;
/** What the Site leaves out of the app: books and attachments, Create, the XIAO camera, and the shared Library. */
const HIDDEN = ["attach", "create", "xiao", "library"];
const noStore = { "Cache-Control": "no-store" };

type OpenAIResult = { ok: boolean; status: number; body: { error?: { code?: string } } & Record<string, unknown> };

async function postOpenAI(env: Cloudflare.Env, path: string, payload: unknown, signal: AbortSignal): Promise<OpenAIResult> {
  const response = await paidFetch(env)(openai(env) + path, {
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
async function paused(env: Cloudflare.Env, ctx: ExecutionContext) {
  await pause(env);
  scheduleSweep(env, ctx);
  return refusal("paused");
}

/**
 * An opaque id for this ChatGPT visitor, the same on every visit and different for every visitor: a keyed hash of
 * the user id, so the page never sees the id itself. The page keeps its chats on the device for one visitor at a time
 * and clears them when this changes (web/store.js), so the key is VISITOR_SECRET, never the OpenAI key: rotating that
 * key must not forget everyone's chats.
 */
async function visitorTag(env: Cloudflare.Env, user: string) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(`sidekick visitor\0${env.VISITOR_SECRET?.trim() ?? ""}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(user)));
  return Array.from(mac.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Who this visitor is and what the page may show: a sign-in link, the app, or the notice that the week is over.
 * `voiceRelay` tells the page to send its call's SDP offer to /session, which opens the call (no client secret);
 * `idleEndSeconds` is how long a call may sit with nothing happening before the page ends it.
 */
export async function me(request: Request, env: Cloudflare.Env) {
  const user = visitor(request);
  const state = await weekState(env).catch((error) => {
    console.error("Could not read the open week's state", error instanceof Error ? error.message : "Unknown error");
    return "unavailable" as const;
  });
  if (state === "unavailable") {
    return Response.json({ kind: null, closed: "Sidekick is unavailable right now. Please try again later." }, { headers: noStore });
  }
  const id = user ? { visitor: await visitorTag(env, user) } : {};
  const body = state !== "open"
    ? { kind: user ? "visitor" : null, closed: NOTICE[state], ...id }
    : user
      ? { kind: "visitor", signOut: SIGN_OUT, hide: HIDDEN, voiceRelay: true, callObserver: true, idleEndSeconds: CALLS.idleEndSeconds, ...id }
      : { kind: null, signIn: SIGN_IN };
  return Response.json(body, { headers: noStore });
}

/** Open a Realtime call on the owner's key for the page's SDP offer: its id (from Location) and SDP answer. */
async function createCall(env: Cloudflare.Env, model: string, options: ReturnType<typeof realtimeOptions>, offer: string): Promise<Created> {
  const form = new FormData();
  form.set("sdp", offer);
  form.set("session", JSON.stringify({
    type: "realtime",
    model,
    instructions: voiceInstructions(options),
    output_modalities: ["audio"],
    audio: realtimeAudio(options),
    tools: VOICE_TOOLS,
    tool_choice: "auto",
  }));
  const response = await paidFetch(env)(openai(env) + "/realtime/calls", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey(env)}` },
    body: form,
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) return { ok: false, status: response.status, body: await response.json().catch(() => ({})) as { error?: { code?: string } } };
  const id = response.headers.get("Location")?.match(/\/realtime\/calls\/([^/?#]+)$/)?.[1];
  const sdp = await response.text();
  if (!id) throw new Error("OpenAI answered the call without its id");
  return { ok: true, id: decodeURIComponent(id), sdp };
}

// Version 2 pages can keep the observer attached. Older tabs get the existing reload prompt.
const standbyClient = z.object({ callVersion: z.literal(2) });
function reloadRequired() {
  return Response.json(
    { error: "Please reload Sidekick to start a voice call.", code: "reload_required", final: true },
    { status: 409, headers: noStore },
  );
}

/**
 * Start a voice call: the page posts its options and SDP offer; the worker opens the call on the owner's key and
 * answers with the SDP answer, the call's id, and how many seconds it runs without a report. Nothing here can open a second call.
 */
export async function startSession(request: Request, env: Cloudflare.Env, user: string, ctx: ExecutionContext) {
  if (!apiKey(env)) return Response.json({ error: "OPENAI_API_KEY not set" }, { status: 503, headers: noStore });
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  const offer = (read.value as { sdp?: unknown } | null)?.sdp;
  if (typeof offer !== "string" || !offer.startsWith("v=") || offer.length > SDP_LENGTH) {
    return Response.json({ error: "A WebRTC offer is required." }, { status: 400, headers: noStore });
  }
  if (!standbyClient.safeParse(read.value).success) return reloadRequired();
  const options = realtimeOptions(read.value, env.OPENAI_REALTIME_MODEL);
  try {
    const admitted = await admitCall(env, user, async () => {
      const created = await createCall(env, options.model, options, offer);
      if (created.ok || options.model === FALLBACK_MODEL || !rejectedModel(created)) return created;
      return createCall(env, FALLBACK_MODEL, options, offer);
    });
    if (admitted.ok) {
      const { call, sdp } = admitted;
      const paidSeconds = Math.floor((call.paidUntil - Date.now()) / 1000);
      if (call.paidUntil <= Date.now()) {
        await hangUp(env, user, call.id, ctx);
        return refusal("ended");
      }
      return Response.json({ sdp, call: call.id, paidSeconds }, { headers: noStore });
    }
    const failure = admitted.failure as Extract<Created, { ok: false }>;
    console.error("Realtime call request failed", failure.status, failure.body.error?.code);
    if (spendLimitReached(failure.status, failure.body.error?.code)) return await paused(env, ctx);
  } catch (error) {
    if (error instanceof NotSent && error.refusal) return error.refusal;
    console.error("Realtime call request failed", error instanceof Error ? error.name : "UnknownError");
  }
  return Response.json({ error: "Could not start an OpenAI Realtime call" }, { status: 502, headers: noStore });
}

/** A live call's page reporting in with `{ call }`: see reportIn. A report that names no call of this user's gets nothing. */
export async function heartbeat(request: Request, env: Cloudflare.Env, user: string, ctx: ExecutionContext) {
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  const id = (read.value as { call?: unknown } | null)?.call;
  if (!standbyClient.safeParse(read.value).success) {
    await hangUp(env, user, id, ctx);
    return reloadRequired();
  }
  return reportIn(env, user, id);
}

/** Keep an authenticated observation request open for this call. */
export async function observeSession(request: Request, env: Cloudflare.Env, user: string, ctx: ExecutionContext) {
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  return observeCall(env, user, (read.value as { call?: unknown } | null)?.call, request.signal, ctx);
}

/** The page ended its call `{ call }`: see hangUp. */
export async function endSession(request: Request, env: Cloudflare.Env, user: string, ctx: ExecutionContext) {
  const read = await readJson(request, LOOKUP_BODY_LIMIT);
  if (read instanceof Response) return read;
  return hangUp(env, user, (read.value as { call?: unknown } | null)?.call, ctx);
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
export async function lookupRoute(request: Request, env: Cloudflare.Env, _user: string, ctx: ExecutionContext) {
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
  try {
    const answer = await lookup(query.trim(), (context as string | undefined)?.trim() || "", {
      apiKey: key, signal: request.signal, mode: "voice", api: openai(env), send: paidFetch(env),
    });
    return Response.json(answer, { headers: noStore });
  } catch (error) {
    const failure = error as { name?: string; openai?: { status: number; code?: string } };
    if (error instanceof NotSent && error.refusal) return error.refusal;
    console.error("Lookup failed", failure.name, failure.openai?.status, failure.openai?.code);
    if (failure.openai && spendLimitReached(failure.openai.status, failure.openai.code)) return await paused(env, ctx);
    if (failure.name === "TimeoutError") return Response.json({ error: "The lookup took too long." }, { status: 504, headers: noStore });
    return Response.json({ error: "Could not look that up right now." }, { status: 502, headers: noStore });
  }
}

function clean(text: unknown, max: number) {
  return typeof text === "string" ? text.trim().slice(0, max) : "";
}

type ToolCall = { type: "function_call"; name: string; arguments: string; call_id: string };

/**
 * Typed chat with web search and the weather; a camera image can be saved to the visitor's scrapbook. Each round may
 * search the web once.
 */
export async function chat(request: Request, env: Cloudflare.Env, _user: string, ctx: ExecutionContext) {
  const key = apiKey(env);
  if (!key) return Response.json({ error: "OPENAI_API_KEY not set" }, { status: 503, headers: noStore });
  const read = await readJson(request, CHAT_BODY_LIMIT);
  if (read instanceof Response) return read;
  const parsed = chatInput(read.value);
  if (parsed.error) return Response.json({ error: parsed.error }, { status: 400, headers: noStore });
  const { turns, image, language } = parsed;
  let searchesLeft = CHAT_SEARCHES;

  const instructions = INSTRUCTIONS + realtimeOptions({ language }).languageInstruction + CHAT_INSTRUCTIONS;
  const input: unknown[] = chatMessages(turns, image);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]);
  let model = TEXT_MODEL;
  const ask = (toolChoice: string) => {
    const tools = [...(searchesLeft > 0 ? [WEB_SEARCH_TOOL] : []), WEATHER_TOOL, ...(image ? [MEMORY_TOOL] : [])];
    return postOpenAI(env, "/responses", {
      model, instructions, input, tools, store: false, include: ["reasoning.encrypted_content"],
      tool_choice: toolChoice, parallel_tool_calls: false, reasoning: { effort: "low" },
      max_output_tokens: CHAT_OUTPUT_TOKENS, max_tool_calls: 1,
    }, signal);
  };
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
      searchesLeft = Math.max(0, searchesLeft - output.filter((item) => item.type === "web_search_call").length);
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
    if (error instanceof NotSent && error.refusal) return error.refusal;
    console.error("OpenAI chat request failed", error instanceof Error ? error.name : "UnknownError");
    if (error instanceof Error && error.name === "TimeoutError") {
      return Response.json({ error: "Sidekick took too long to reply. Try again." }, { status: 504, headers: noStore });
    }
    return Response.json({ error: "Sidekick could not reply. Try again." }, { status: 502, headers: noStore });
  }
  if (result && spendLimitReached(result.status, result.body.error?.code)) return await paused(env, ctx);
  return Response.json({ error: "Sidekick could not reply. Try again." }, { status: 502, headers: noStore });
}
