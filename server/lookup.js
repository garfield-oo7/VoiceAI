import express, { Router } from "express";
import { stillOpen } from "./guests.js";
import { LOOKUP_CONTEXT_LENGTH, LOOKUP_QUERY_LENGTH, lookup as lookupWeb } from "../site/lib/assistant.mjs";

/** Answer a question from the live web: { answer, sources: [{ title, url }] }. The route serves the voice call. */
export async function lookup(query, context, { env, signal, mode = "research" }) {
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw Object.assign(new Error("OPENAI_API_KEY not set"), { status: 503 });
  return lookupWeb(query, context, {
    apiKey, signal: AbortSignal.any([signal, env.signal].filter(Boolean)), mode,
    onUsage: mode === "voice" ? usage => console.debug("Voice web lookup usage", usage) : undefined,
  });
}

const router = Router();

router.post("/", express.json({ limit: "16kb" }), stillOpen, async (req, res) => {
  res.set("Cache-Control", "no-store");
  const { query, context } = req.body ?? {};
  if (typeof query !== "string" || !query.trim() || query.length > LOOKUP_QUERY_LENGTH) {
    return res.status(400).json({ error: `A query of at most ${LOOKUP_QUERY_LENGTH} characters is required.` });
  }
  if (context !== undefined && (typeof context !== "string" || context.length > LOOKUP_CONTEXT_LENGTH)) {
    return res.status(400).json({ error: `The context must be text of at most ${LOOKUP_CONTEXT_LENGTH} characters.` });
  }
  const disconnect = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) disconnect.abort();
  });
  try {
    res.json(await lookup(query.trim(), context?.trim() || "", { env: req.principal.env, signal: disconnect.signal, mode: "voice" }));
  } catch (error) {
    if (disconnect.signal.aborted) return;
    console.error("Lookup failed.", error.name, error.message);
    if (error.name === "TimeoutError") return res.status(504).json({ error: "The lookup took too long." });
    res.status(error.status ?? 502).json({ error: "Could not look that up right now." });
  }
});

export default router;
