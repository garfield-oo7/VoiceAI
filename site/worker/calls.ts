// The Site's voice calls. The worker opens each Realtime call itself (the page sends its SDP offer and gets back only
// the answer, never a credential) and records it in D1 with the time it may run until. Each time its page reports in,
// that time moves to a minute from then; once it passes (the tab closed or crashed), the week closes, or the page ends
// the call, the worker hangs it up. verdict() is the one rule for what happens to a call; everything here acts on it.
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
async function hangUpAtOpenAI(env: Cloudflare.Env, id: string) {
  try {
    const response = await fetch(`${openai(env)}/realtime/calls/${encodeURIComponent(id)}/hangup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey(env)}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok || response.status === 404) return true;
    console.error("Realtime hangup failed", response.status);
  } catch (error) {
    console.error("Realtime hangup failed", error instanceof Error ? error.name : "UnknownError");
  }
  return false;
}

/**
 * Persist the end request before contacting OpenAI. An ending row uses paid_until as its next retry time.
 * Give this attempt time to finish before a sweep takes over, including if the worker dies during the request.
 */
async function endCall(env: Cloudflare.Env, id: string, now: number, expiredBy?: number) {
  const db = database(env);
  const retryAt = now + 20_000;
  const live = expiredBy === undefined ? "state = 'live'" : "(state = 'live' AND paid_until <= ?)";
  const claimed = await db.prepare(
    `UPDATE calls SET state = 'ending', paid_until = ? WHERE id = ? AND (${live} OR (state = 'ending' AND paid_until <= ?))`,
  ).bind(retryAt, id, ...(expiredBy === undefined ? [] : [expiredBy]), now).run();
  if (!claimed.meta.changes) return (await readCall(db, id))?.state === "ended";

  if (await hangUpAtOpenAI(env, id)) {
    await db.prepare("UPDATE calls SET state = 'ended' WHERE id = ? AND state = 'ending'").bind(id).run();
    return true;
  }
  await db.prepare("UPDATE calls SET paid_until = 0 WHERE id = ? AND state = 'ending' AND paid_until = ?")
    .bind(id, retryAt).run();
  return false;
}

/** Retry pending hangups and end expired calls whenever the worker serves a request. */
export async function sweep(env: Cloudflare.Env, now = Date.now()) {
  if (!env.DB || !apiKey(env)) return;
  const week = await weekState(env, now);
  const live = week === "open" ? "(state = 'live' AND paid_until <= ?)" : "state = 'live'";
  const { results } = await database(env).prepare(
    `SELECT id FROM calls WHERE ${live} OR (state = 'ending' AND paid_until <= ?)`,
  ).bind(...(week === "open" ? [now, now] : [now])).all<{ id: string }>();
  await Promise.all(results.map(({ id }) => endCall(env, id, now, week === "open" ? now : undefined)));
}

export type Created = { ok: true; id: string; sdp: string } | { ok: false; status: number; body: { error?: { code?: string } } };

/** Open a call for `user` at OpenAI with `create`, and record it before its answer goes back. */
export async function admitCall(
  env: Cloudflare.Env, user: string, create: () => Promise<Created>,
): Promise<{ ok: true; call: Call; sdp: string } | { ok: false; failure: Created }> {
  const created = await create();
  if (!created.ok) return { ok: false, failure: created };
  const call: Call = { id: created.id, user, day: singaporeDay(), paidUntil: Date.now() + LEASE_MS, state: "live" };
  try {
    await database(env).prepare("INSERT INTO calls (id, user, day, paid_until, state) VALUES (?, ?, ?, ?, 'live')")
      .bind(call.id, call.user, call.day, call.paidUntil).run();
  } catch (error) {
    await hangUpAtOpenAI(env, call.id);
    throw error;
  }
  return { ok: true, call, sdp: created.sdp };
}

/**
 * How long the call runs on without another report. The field keeps its old name, paidSeconds, so a tab opened before
 * the limits went keeps its call.
 */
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
    await endCall(env, call.id, now, week === "open" ? now : undefined);
    return callOver();
  }
  const paidUntil = Math.max(call.paidUntil, now + LEASE_MS);
  const renewed = await db.prepare("UPDATE calls SET paid_until = MAX(paid_until, ?) WHERE id = ? AND state = 'live'")
    .bind(paidUntil, call.id).run();
  return renewed.meta.changes ? untilAnswer({ ...call, paidUntil }, now) : callOver();
}

/** The page ended its call (End, a minute of quiet, the tab closing): hang it up now if it is this user's and live. */
export async function hangUp(env: Cloudflare.Env, user: string, id: unknown) {
  const call = typeof id === "string" ? await readCall(database(env), id) : null;
  if (call?.user === user && call.state !== "ended" && !(await endCall(env, call.id, Date.now()))) {
    return new Response(null, { status: 202, headers: noStore });
  }
  return new Response(null, { status: 204, headers: noStore });
}
