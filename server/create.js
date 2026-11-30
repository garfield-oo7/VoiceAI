import { readFileSync } from "node:fs";
import { Router } from "express";
import { createRoute } from "../site/lib/create.mjs";

const router = Router();
const ownerPrompt = readFileSync(new URL("./prompts/create-system.md", import.meta.url), "utf8");

router.use(async (req, res, next) => {
  const route = createRoute(req.method, req.path);
  if (!route) return next();
  const reply = await route(req.body, req.principal.env, ownerPrompt);
  res.status(reply.status);
  reply.headers.forEach((value, name) => res.set(name, value));
  if (req.method === "HEAD") return res.end();
  return res.send(Buffer.from(await reply.arrayBuffer()));
});

export default router;
