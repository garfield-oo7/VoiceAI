import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import dotenv from "dotenv";
import express, { Router } from "express";
import { findGuest, leaving, sameKey, signIn, touch, wipe } from "./guests.js";

// The only file that reads process.env (bar PORT and SIDEKICK_TRIP_DIR). Everything that spends a key gets it from the
// request's principal as `env`, with no default, so a path that forgets to pass one throws instead of spending the
// owner's key.
dotenv.config({ quiet: true });

const OWNER = Object.freeze({ kind: "owner", id: "owner", env: process.env });
/**
 * What a guest runs on besides their own OpenAI key: the owner's ElevenLabs key and the model names, and nothing else
 * from .env. No designed voices (they fill the account's voice slots), and narration falls to the default narrator.
 */
const GUEST_ENV = Object.freeze({
  ...Object.fromEntries([
    "ELEVENLABS_API_KEY", "ELEVENLABS_MODEL", "OPENAI_REALTIME_MODEL", "OPENAI_TEXT_MODEL", "OPENAI_DETAILED_MODEL",
    "OPENAI_MAX_MODEL",
  ].filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
  BOOK_DESIGNED_VOICES_MAX: "0",
});
const GUEST_COOKIE = "sk_guest";
const KEY_HEADER = "X-OpenAI-Key";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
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
/** Guest sign-ins per address, failed or not: { count, resetAt }. Each one asks OpenAI about a key. */
const GUEST_SIGN_INS = 10;
const guestTries = new Map();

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
  res.set({
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "SAMEORIGIN",
    // A guest's tab holds their OpenAI key, so only this site's script files run: no inline or injected script.
    "Content-Security-Policy": "script-src 'self'; object-src 'none'; base-uri 'self'",
  });
  const origin = req.get("Origin");
  if (origin === undefined || ["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  let host = null;
  try {
    host = new URL(origin).host;
  } catch {}
  if (host && (host === req.get("Host") || host === req.host)) return next();
  res.status(403).json({ error: "Requests from another site are refused." });
}

/**
 * A passcode, an owner cookie or a key travels only over HTTPS (the tunnel says so in X-Forwarded-Proto, trusted from
 * loopback only) or from a browser on this machine: a loopback socket and a local host name. A LAN client over plain
 * HTTP is neither, whatever Host it sends.
 */
const privateLink = (req) => req.secure || (LOOPBACK.has(req.socket.remoteAddress) && LOCAL_HOSTS.has(req.hostname));

/** The guest's env: this request's key, and the session's signal, which stops every provider call when it closes. */
export function guestPrincipal(session, key) {
  return {
    kind: "guest", id: session.id, session,
    env: Object.freeze({ ...GUEST_ENV, ...(key && { OPENAI_API_KEY: key }), signal: session.controller.signal }),
  };
}

/** Count one try from `req`'s address in `map`; true when it is over `max` for the window (and Retry-After is set). */
function overLimit(map, req, res, max) {
  const now = Date.now();
  let entry = map.get(req.ip);
  if (!entry || entry.resetAt <= now) map.set(req.ip, entry = { count: 0, resetAt: now + TRY_WINDOW_MS });
  if (entry.count < max) return false;
  res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
  return true;
}

/**
 * Sets req.principal for every request: the owner, a guest (whose env holds the OpenAI key from this request's
 * header, if any), or null. A guest cookie whose session is gone sets req.sessionGone. Never rejects.
 */
export function resolvePrincipal(req, _res, next) {
  req.principal = null;
  if (privateLink(req) && isOwnerToken(cookie(req, OWNER_COOKIE))) {
    req.principal = OWNER;
    return next();
  }
  const token = cookie(req, GUEST_COOKIE);
  const session = findGuest(token);
  if (session) {
    touch(session);
    const key = privateLink(req) ? req.get(KEY_HEADER)?.trim() : "";
    req.principal = guestPrincipal(session, key);
  } else if (token) {
    req.sessionGone = true;
  }
  next();
}

function signedOut(req, res) {
  res.set("Cache-Control", "no-store").status(401).json(req.sessionGone
    ? { error: "Your guest session ended. Sign in again to carry on.", code: "session_gone" }
    : { error: "Sign in to use Sidekick.", code: "signed_out" });
}

/** Every route after this one needs a principal: a route added later is protected by default. */
export function requirePrincipal(req, res, next) {
  if (req.principal) return next();
  signedOut(req, res);
}

/** The owner's own things (the XIAO camera, the trip folder): never a guest's. */
export function ownerOnly(req, res, next) {
  if (req.principal?.kind === "owner") return next();
  res.status(403).json({ error: "Only the owner can use this." });
}

/** POST /frame from the XIAO board, which cannot hold a cookie: it sends X-Frame-Token instead. */
export function frameToken(req, res, next) {
  if (FRAME_TOKEN && same(req.get("X-Frame-Token") ?? "", FRAME_TOKEN)) return next();
  res.status(403).json({ error: "Camera token required." });
}

export const authRouter = Router();

authRouter.get("/me", (req, res) => {
  res.set("Cache-Control", "no-store").json({ kind: req.principal?.kind ?? null, liveBeta: req.principal?.kind === "owner" });
});

/** Proves a key with one free call: true, false when OpenAI refuses it, or throws when OpenAI can't be reached. */
async function keyWorks(key) {
  const response = await fetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  if (response.status === 401 || response.status === 403) return false;
  if (!response.ok) throw new Error(`OpenAI returned HTTP ${response.status}`);
  return true;
}

/**
 * Start a guest session on the caller's own OpenAI key, or carry on the one this browser's cookie names when it is on
 * the same key. A different key on this browser is a different person: the old session is wiped. Carrying on (each
 * page load asks for the key again) neither counts as a sign-in nor asks OpenAI again: the key was proven at the start.
 */
authRouter.post("/guest", express.json({ limit: "1kb" }), async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!privateLink(req)) return res.status(400).json({ error: "Open Sidekick over https to use your own key." });
  const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
  const current = req.principal?.kind === "guest" ? req.principal.session : null;
  if (!sameKey(current, key)) {
    if (overLimit(guestTries, req, res, GUEST_SIGN_INS)) {
      return res.status(429).json({ error: "Too many sign-ins. Wait ten minutes, then try again." });
    }
    guestTries.get(req.ip).count++;
    if (!/^\S{20,300}$/.test(key)) {
      return res.status(400).json({ error: "Paste an OpenAI API key. It starts with sk-.", code: "key_rejected" });
    }
    try {
      if (!await keyWorks(key)) {
        return res.status(401).json({ error: "OpenAI didn't accept that key. Check it and try again.", code: "key_rejected" });
      }
    } catch (error) {
      console.error("Guest key check failed.", error.name);
      return res.status(502).json({ error: "Couldn't reach OpenAI to check the key. Try again." });
    }
  }
  let session;
  try {
    session = await signIn(current, key);
  } catch (error) {
    return res.status(error.status ?? 500).json({ error: error.message });
  }
  // A session cookie: the browser drops it when it closes, and the server wipes the session when the tab leaves.
  res.cookie(GUEST_COOKIE, session.token, { httpOnly: true, sameSite: "lax", secure: req.secure, path: "/" });
  res.clearCookie(OWNER_COOKIE, { path: "/" });
  res.json({ kind: "guest" });
});

/** Any request keeps a guest session alive; open pages also send this every 15 s. */
authRouter.post("/heartbeat", (req, res) => {
  if (!req.principal) return signedOut(req, res);
  res.set("Cache-Control", "no-store").status(204).end();
});

/** The page's pagehide beacon (cookie only): the session is wiped after a grace period unless a request comes first. */
authRouter.post("/leave", (req, res) => {
  if (req.principal?.kind === "guest") leaving(req.principal.session);
  res.status(204).end();
});

/** Sign out this device. A guest's session and everything it made are wiped now. */
authRouter.post("/signout", async (req, res) => {
  if (req.principal?.kind === "guest") await wipe(req.principal.session, "signed out");
  res.clearCookie(OWNER_COOKIE, { path: "/" }).clearCookie(GUEST_COOKIE, { path: "/" });
  res.set("Cache-Control", "no-store").status(204).end();
});

authRouter.post("/owner", express.json({ limit: "1kb" }), (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!PASSCODE) return res.status(503).json({ error: "Owner sign-in is not set up on this server." });
  if (!privateLink(req)) return res.status(400).json({ error: "Open Sidekick over https to sign in as the owner." });
  if (overLimit(tries, req, res, TRIES)) return res.status(429).json({ error: "Too many tries. Wait ten minutes, then try again." });
  const passcode = req.body?.passcode;
  if (typeof passcode !== "string" || !same(passcode.trim(), PASSCODE)) {
    tries.get(req.ip).count++;
    return res.status(401).json({ error: "That passcode is not right.", code: "wrong_passcode" });
  }
  tries.delete(req.ip);
  res.cookie(OWNER_COOKIE, ownerToken(), {
    httpOnly: true, sameSite: "lax", secure: req.secure, path: "/", maxAge: OWNER_DAYS * 86_400_000,
  });
  res.json({ kind: "owner", liveBeta: true });
});
