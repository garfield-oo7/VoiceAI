import { readFileSync } from "node:fs";
import { Router } from "express";
import { createRoute } from "../site/lib/create.mjs";
import { guestVoice } from "./book/media.js";
import { spend } from "./guests.js";

const router = Router();
const ownerPrompt = readFileSync(new URL("./prompts/create-system.md", import.meta.url), "utf8");

/** A guest narrates on the owner's ElevenLabs key: premade voices only, within the session's character budget. */
async function guestNarration(req) {
  const { text, voiceId } = req.body ?? {};
  if (typeof text !== "string" || !text.trim() || text.length > 2500) return null; // the route itself refuses these
  if (!await guestVoice(voiceId, req.principal.env)) return { status: 403, error: "Guests can narrate with the standard voices only." };
  try {
    spend(req.principal, "narrateChars", text.length);
  } catch (error) {
    return { status: error.status, error: error.message };
  }
  return null;
}

router.use(async (req, res, next) => {
  const route = createRoute(req.method, req.path);
  if (!route) return next();
  if (req.principal.kind === "guest" && req.method === "POST" && req.path.toLowerCase().replace(/\/$/, "") === "/narrate") {
    const refused = await guestNarration(req);
    if (refused) return res.status(refused.status).json({ error: refused.error });
  }
  const reply = await route(req.body, req.principal.env, ownerPrompt);
  res.status(reply.status);
  reply.headers.forEach((value, name) => res.set(name, value));
  if (req.method === "HEAD") return res.end();
  return res.send(Buffer.from(await reply.arrayBuffer()));
});

export default router;
