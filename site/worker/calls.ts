// The Site records each OpenAI call in D1. Heartbeats can renew only through the last verified activity deadline.
// An ending call stays eligible for cleanup until OpenAI confirms the hangup.
import { database, singaporeDay, weekState } from "./open-week";
import { apiKey, openai } from "./openai";

export const CALLS = {
  /** A call whose page stops reporting in is hung up this long after its last report, at the next request served. */
  leaseSeconds: 60,
  /** The page ends a call after this long with nothing said, heard, typed or answered (web/live/call.js). */
  idleEndSeconds: 60,
};

/** A row of the calls table. `paidUntil` (the paid_until column) is when the call is hung up unless its page reports in. */
export type Call = { id: string; user: string; day: string; paidUntil: number; state: "live" | "ending" | "ended" };

const LEASE_MS = CALLS.leaseSeconds * 1000;
const HANGUP_TIMEOUT_MS = 15_000;
// Allow the upstream timeout to settle before another worker takes over.
const HANGUP_CLAIM_MS = HANGUP_TIMEOUT_MS + 5_000;
export const D1_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
// The observer owns standby while its request is live. The page must still renew its independent lease.
const expired = (now: string) => `paid_until <= ${now} AND
  (observer_until <= ${D1_NOW_MS} OR COALESCE(lease_until, paid_until) <= ${now})`;
const noStore = { "Cache-Control": "no-store" };

/**
 * Hang up a Realtime call at OpenAI: true once it is over there (hung up now, or already gone). Hanging up a call the
 * page had just ended ran past a 5 s wait twice and once took about 5.5 s (measured 2026-12-01), so the wait is 15 s.
 */
export async function hangUpAtOpenAI(env: Cloudflare.Env, id: string, timeout = HANGUP_TIMEOUT_MS) {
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
    `UPDATE calls SET state = ?1, hangup_claim_until = CASE WHEN ?1 = 'ending' THEN ${D1_NOW_MS} ELSE 0 END
     WHERE id = ?2 AND state = 'ending' AND hangup_claim_until = ?3`,
  ).bind(ended ? "ended" : "ending", id, claimUntil).run();
}

export async function expireCall(env: Cloudflare.Env, id: string, expiredBy?: number, user?: string) {
  const claimed = await database(env).prepare(
    `UPDATE calls SET state = 'ending', paid_until = 0 WHERE id = ?1 AND state = 'live'
     AND (?2 IS NULL OR (${expired("?2")})) AND (?3 IS NULL OR user = ?3)`,
  ).bind(id, expiredBy ?? null, user ?? null).run();
  if (claimed.meta.changes) await finishHangup(env, id);
  return Boolean(claimed.meta.changes);
}

/** Retry pending hangups and end expired calls whenever the worker serves a request. */
async function sweep(env: Cloudflare.Env, now = Date.now()) {
  if (!env.DB || !apiKey(env)) return;
  const week = await weekState(env, now);
  const live = week === "open" ? `(state = 'live' AND ${expired("?1")})` : "state = 'live'";
  const { results } = await database(env).prepare(
    `SELECT id, state FROM (
       SELECT * FROM (SELECT id, state, paid_until AS due, 0 AS retry FROM calls
                      WHERE ${live} ORDER BY paid_until LIMIT 2)
       UNION ALL
       SELECT * FROM (SELECT id, state, hangup_claim_until AS due, 1 AS retry FROM calls
                      WHERE state = 'ending' AND hangup_claim_until <= ${D1_NOW_MS}
                      ORDER BY hangup_claim_until LIMIT 1)
     ) ORDER BY retry DESC, due LIMIT 2`,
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
  const now = Date.now();
  const standbyUntil = now + CALLS.idleEndSeconds * 1000;
  const leaseUntil = Math.min(now + LEASE_MS, Date.parse(env.OPEN_UNTIL ?? ""));
  const call: Call = { id: created.id, user, day: singaporeDay(now), paidUntil: Math.min(leaseUntil, standbyUntil), state: "live" };
  try {
    await database(env).prepare("INSERT INTO calls (id, user, day, paid_until, lease_until, standby_until, successor_until, state) VALUES (?, ?, ?, ?, ?, ?, 0, 'live')")
      .bind(call.id, call.user, call.day, call.paidUntil, leaseUntil, standbyUntil).run();
  } catch (error) {
    await hangUpAtOpenAI(env, call.id);
    throw error;
  }
  return { ok: true, call, sdp: created.sdp };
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
  if (typeof id !== "string") return callOver();
  if (await weekState(env) !== "open") {
    await expireCall(env, id, undefined, user);
    return callOver();
  }
  const db = database(env);
  const closesAt = Date.parse(env.OPEN_UNTIL ?? "");
  // A previous Worker may have inserted this row without a standby deadline during rollout.
  // Its existing paid time is the last grant we can verify.
  const reportedAt = Date.now();
  const renewed = await db.prepare(
    `UPDATE calls SET paid_until = MIN(MAX(COALESCE(lease_until, paid_until), ?1), COALESCE(standby_until, paid_until), ?2),
         lease_until = MIN(MAX(COALESCE(lease_until, paid_until), ?1), ?2)
     WHERE id = ?3 AND user = ?4 AND state = 'live' AND (paid_until > ?5 OR
       (observer_until > ${D1_NOW_MS} AND lease_until > ?5))
     RETURNING paid_until, paid_until = COALESCE(standby_until, paid_until) AS standby`,
  ).bind(reportedAt + LEASE_MS, closesAt, id, user, reportedAt).first<{ paid_until: number; standby: number }>();
  if (!renewed) {
    await expireCall(env, id, Date.now(), user);
    return callOver();
  }
  const paidSeconds = Math.max(0, Math.floor((renewed.paid_until - Date.now()) / 1000));
  return Response.json({ paidSeconds, standby: Boolean(renewed.standby) }, { headers: noStore });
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
