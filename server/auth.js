import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import dotenv from "dotenv";
import express, { Router } from "express";

// The only file that reads process.env (bar PORT and SIDEKICK_TRIP_DIR). Everything that spends a key gets it from the
// request's principal as `env`, with no default, so a path that forgets to pass one throws instead of spending the
// owner's key.
dotenv.config({ quiet: true });

const OWNER = Object.freeze({ kind: "owner", id: "owner", env: process.env });
const PASSCODE = process.env.OWNER_PASSCODE?.trim() || "";
const FRAME_TOKEN = process.env.XIAO_TOKEN?.trim() || "";
// A restart keeps the owner signed in; changing the passcode signs every device out.
const SECRET = process.env.SESSION_SECRET?.trim() || (PASSCODE && digest(`sidekick owner cookie\0${PASSCODE}`));
const OWNER_COOKIE = "sk_owner";
const OWNER_DAYS = 30;
const TRIES = 5;
const TRY_WINDOW_MS = 10 * 60_000;
/** Failed passcode tries per address: { count, resetAt }. */
const tries = new Map();

if (!PASSCODE) console.warn("OWNER_PASSCODE is not set, so nobody can sign in as the owner.");
if (!FRAME_TOKEN) console.warn("XIAO_TOKEN is not set, so the XIAO camera cannot post frames.");

function digest(text) {
  return createHash("sha256").update(text).digest();
}

/** Constant-time string comparison, on digests so different lengths take the same path. */
function same(a, b) {
  return timingSafeEqual(digest(a), digest(b));
}

const sign = (expiry) => createHmac("sha256", SECRET).update(`v1.${expiry}`).digest("base64url");

/** `v1.<expiry seconds>.<HMAC>`: stateless, so it survives a restart. */
function ownerToken() {
  const expiry = Math.floor(Date.now() / 1000) + OWNER_DAYS * 86_400;
  return `v1.${expiry}.${sign(expiry)}`;
}

function isOwnerToken(value) {
  const [version, expiry, mac] = value?.split(".") ?? [];
  return Boolean(SECRET) && version === "v1" && /^\d{1,12}$/.test(expiry) && Number(expiry) > Date.now() / 1000 &&
    same(mac ?? "", sign(expiry));
}

function cookie(req, name) {
  for (const part of req.get("Cookie")?.split(";") ?? []) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/**
 * Security headers, and no state-changing request from another site's page. A request with no Origin (curl, the XIAO
 * board, a same-origin GET) passes; SameSite=Lax already keeps the cookie off cross-site POSTs.
 */
export function guard(req, res, next) {
  res.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "SAMEORIGIN" });
  const origin = req.get("Origin");
  if (origin === undefined || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  let host = null;
  try {
    host = new URL(origin).host;
  } catch {}
  if (host && (host === req.get("Host") || host === req.host)) return next();
  res.status(403).json({ error: "Requests from another site are refused." });
}

/** Sets req.principal (the owner, or null) for every request. Never rejects. */
export function resolvePrincipal(req, _res, next) {
  req.principal = isOwnerToken(cookie(req, OWNER_COOKIE)) ? OWNER : null;
  next();
}

/** Every route after this one needs a principal: a route added later is protected by default. */
export function requirePrincipal(req, res, next) {
  if (req.principal) return next();
  res.set("Cache-Control", "no-store").status(401).json({ error: "Sign in to use Sidekick.", code: "signed_out" });
}

/** POST /frame from the XIAO board, which cannot hold a cookie: it sends X-Frame-Token instead. */
export function frameToken(req, res, next) {
  if (FRAME_TOKEN && same(req.get("X-Frame-Token") ?? "", FRAME_TOKEN)) return next();
  res.status(403).json({ error: "Camera token required." });
}

export const authRouter = Router();

authRouter.get("/me", (req, res) => {
  res.set("Cache-Control", "no-store").json({ kind: req.principal?.kind ?? null });
});

authRouter.post("/owner", express.json({ limit: "1kb" }), (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!PASSCODE) return res.status(503).json({ error: "Owner sign-in is not set up on this server." });
  const now = Date.now();
  let entry = tries.get(req.ip);
  if (!entry || entry.resetAt <= now) tries.set(req.ip, entry = { count: 0, resetAt: now + TRY_WINDOW_MS });
  if (entry.count >= TRIES) {
    res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
    return res.status(429).json({ error: "Too many tries. Wait ten minutes, then try again." });
  }
  const passcode = req.body?.passcode;
  if (typeof passcode !== "string" || !same(passcode.trim(), PASSCODE)) {
    entry.count++;
    return res.status(401).json({ error: "That passcode is not right.", code: "wrong_passcode" });
  }
  tries.delete(req.ip);
  res.cookie(OWNER_COOKIE, ownerToken(), {
    httpOnly: true, sameSite: "lax", secure: req.secure, path: "/", maxAge: OWNER_DAYS * 86_400_000,
  });
  res.json({ kind: "owner" });
});
