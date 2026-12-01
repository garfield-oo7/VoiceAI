// The Site records each OpenAI call in D1. A live lease can renew until OPEN_UNTIL.
// An ending call stays eligible for cleanup until OpenAI confirms the hangup.
import { database, singaporeDay, weekState, type WeekState } from "./open-week";
import { apiKey, openai } from "./openai";

export const CALLS = {
  /** A call whose page stops reporting in is hung up this long after its last report, at the next request served. */
  leaseSeconds: 60,
  /** The page ends a call after this long with nothing said, heard, typed or answered (web/live/call.js). */
  idleEndSeconds: 60,
};

/** A row of the calls table. `paidUntil` (the paid_until column) is when the call is hung up unless its page reports in. */
export type Call = { id: string; user: string; day: string; paidUntil: number; state: "live" | "ending" | "ended" };
type Verdict = "ended" | "hang up" | "renew";

const LEASE_MS = CALLS.leaseSeconds * 1000;
const HANGUP_TIMEOUT_MS = 15_000;
// Allow the upstream timeout to settle before another worker takes over.
const HANGUP_CLAIM_MS = HANGUP_TIMEOUT_MS + 5_000;
const D1_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const noStore = { "Cache-Control": "no-store" };

/** What happens to `call` now: it has ended; it is hung up (its page stopped reporting in, or the week closed or paused); or it runs on. */
export function verdict(call: Call, now: number, week: WeekState): Verdict {
  if (call.state !== "live") return "ended";
  return week !== "open" || call.paidUntil <= now ? "hang up" : "renew";
}

const COLUMNS = "id, user, day, paid_until AS paidUntil, state";

function readCall(db: D1Database, id: string) {
  return db.prepare(`SELECT ${COLUMNS} FROM calls WHERE id = ?`).bind(id).first<Call>();
}

/**
 * Hang up a Realtime call at OpenAI: true once it is over there (hung up now, or already gone). Hanging up a call the
 * page had just ended ran past a 5 s wait twice and once took about 5.5 s (measured 2026-12-01), so the wait is 15 s.
 */
async function hangUpAtOpenAI(env: Cloudflare.Env, id: string, timeout = HANGUP_TIMEOUT_MS) {
  try {
    const response = await fetch(`${openai(env)}/realtime/calls/${encodeURIComponent(id)}/hangup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey(env)}` },
      signal: AbortSignal.timeout(timeout),
    });
    if (response.ok || response.status === 404) return true;
    console.error("Realtime hangup failed", response.status);
  } catch (error) {
    console.error("Realtime hangup failed", error instanceof Error ? error.name : "UnknownError");
  }
  return false;
}

/** Only the current claim may finish an attempt or release it for retry. */
async function finishHangup(env: Cloudflare.Env, id: string) {
  const db = database(env);
  const started = performance.now();
  const claimUntil = await db.prepare(
    `UPDATE calls SET hangup_claim_until = ${D1_NOW_MS} + ?
     WHERE id = ? AND state = 'ending' AND hangup_claim_until <= ${D1_NOW_MS}
     RETURNING hangup_claim_until`,
  ).bind(HANGUP_CLAIM_MS, id).first<number>("hangup_claim_until");
  if (claimUntil === null) return;

  // Time waiting for D1 also consumes the attempt's budget.
  const timeout = HANGUP_TIMEOUT_MS - Math.ceil(performance.now() - started);
  if (timeout <= 0) return;
  const ended = await hangUpAtOpenAI(env, id, timeout);
  await db.prepare(
    "UPDATE calls SET state = ?, hangup_claim_until = 0 WHERE id = ? AND state = 'ending' AND hangup_claim_until = ?",
  ).bind(ended ? "ended" : "ending", id, claimUntil).run();
}

async function expireCall(env: Cloudflare.Env, id: string, expiredBy?: number) {
  const claimed = await database(env).prepare(
    "UPDATE calls SET state = 'ending', paid_until = 0 WHERE id = ? AND state = 'live'" +
    (expiredBy === undefined ? "" : " AND paid_until <= ?"),
  ).bind(id, ...(expiredBy === undefined ? [] : [expiredBy])).run();
  if (claimed.meta.changes) await finishHangup(env, id);
}

/** Retry pending hangups and end expired calls whenever the worker serves a request. */
async function sweep(env: Cloudflare.Env, now = Date.now()) {
  if (!env.DB || !apiKey(env)) return;
  const week = await weekState(env, now);
  const live = week === "open" ? "(state = 'live' AND paid_until <= ?)" : "state = 'live'";
  const { results } = await database(env).prepare(
    `SELECT id, state FROM calls WHERE ${live} OR (state = 'ending' AND hangup_claim_until <= ${D1_NOW_MS})`,
  ).bind(...(week === "open" ? [now] : [])).all<Pick<Call, "id" | "state">>();
  await Promise.all(results.map(({ id, state }) =>
    state === "ending" ? finishHangup(env, id) : expireCall(env, id, week === "open" ? now : undefined)));
}

export function scheduleSweep(env: Cloudflare.Env, ctx: ExecutionContext) {
  ctx.waitUntil(sweep(env).catch((error) => {
    console.error("Could not sweep voice calls", error instanceof Error ? error.message : "Unknown error");
  }));
}

export type Created = { ok: true; id: string; sdp: string } | { ok: false; status: number; body: { error?: { code?: string } } };

/** Open a call for `user` at OpenAI with `create`, and record it before its answer goes back. */
export async function admitCall(
  env: Cloudflare.Env, user: string, create: () => Promise<Created>,
): Promise<{ ok: true; call: Call; sdp: string } | { ok: false; failure: Created }> {
  const created = await create();
  if (!created.ok) return { ok: false, failure: created };
  const call: Call = { id: created.id, user, day: singaporeDay(), paidUntil: Math.min(Date.now() + LEASE_MS, Date.parse(env.OPEN_UNTIL ?? "")), state: "live" };
  try {
    await database(env).prepare("INSERT INTO calls (id, user, day, paid_until, state) VALUES (?, ?, ?, ?, 'live')")
      .bind(call.id, call.user, call.day, call.paidUntil).run();
  } catch (error) {
    await hangUpAtOpenAI(env, call.id);
    throw error;
  }
  return { ok: true, call, sdp: created.sdp };
}

/** Remaining lease time in the units expected by the page. */
function untilAnswer(call: Call, now: number) {
  return Response.json({ paidSeconds: Math.max(0, Math.floor((call.paidUntil - now) / 1000)) }, { headers: noStore });
}

function callOver() {
  return Response.json(
    { error: "This voice call has ended. Tap Retry to start a new one.", code: "call_ended", final: true },
    { status: 409, headers: noStore },
  );
}

/**
 * A live call's page reporting in: a live call of this user's runs on until a lease from now. A call that is over, or
 * not this user's, answers 409, final.
 */
export async function reportIn(env: Cloudflare.Env, user: string, id: unknown) {
  const db = database(env);
  const now = Date.now();
  const call = typeof id === "string" ? await readCall(db, id) : null;
  if (!call || call.user !== user) return callOver();
  const week = await weekState(env, now);
  const next = verdict(call, now, week);
  if (next === "ended") return callOver();
  if (next === "hang up") {
    await expireCall(env, call.id, week === "open" ? now : undefined);
    return callOver();
  }
  const closesAt = Date.parse(env.OPEN_UNTIL ?? "");
  const paidUntil = Math.min(Math.max(call.paidUntil, now + LEASE_MS), closesAt);
  const renewed = await db.prepare("UPDATE calls SET paid_until = MIN(MAX(paid_until, ?), ?) WHERE id = ? AND state = 'live'")
    .bind(paidUntil, closesAt, call.id).run();
  return renewed.meta.changes ? untilAnswer({ ...call, paidUntil }, Date.now()) : callOver();
}

/** The page ended its call (End, a minute of quiet, the tab closing): hang it up now if it is this user's and live. */
export async function hangUp(env: Cloudflare.Env, user: string, id: unknown, ctx: ExecutionContext) {
  if (typeof id === "string") {
    const ending = await database(env).prepare(
      "UPDATE calls SET state = 'ending', paid_until = 0 WHERE id = ? AND user = ? AND state = 'live'",
    ).bind(id, user).run();
    if (ending.meta.changes && apiKey(env)) ctx.waitUntil(finishHangup(env, id));
  }
  return new Response(null, { status: 204, headers: noStore });
}
