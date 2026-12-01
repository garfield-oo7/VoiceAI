// The Site's voice calls. The worker opens each Realtime call itself (the page sends its SDP offer and gets back only
// the answer, never a credential), records it in D1 with the time it is paid until, and hangs it up once that time
// passes or the week closes. verdict() is the one rule for what happens to a call; everything here acts on it.
import { LIMITS, database, release, reserve, singaporeDay, weekState, type WeekState } from "./open-week";
import { NotSent, apiKey, openai } from "./openai";

/** A row of the calls table. `paidUntil` is in ms since the epoch. */
export type Call = { id: string; user: string; day: string; paidUntil: number; state: "live" | "ended" };
type Verdict = "ended" | "hang up" | "charge" | "wait";

const SLICE_MS = LIMITS.sliceSeconds * 1000;
const noStore = { "Cache-Control": "no-store" };

/**
 * What happens to `call` now: it has ended; it is hung up (its paid time ran out, or the week closed or paused); its
 * next slice is charged (less than one slice of paid time is left); or it waits. A call is never paid more than two
 * slices ahead of the clock, so a page that reports in too often gets nothing more.
 */
export function verdict(call: Call, now: number, week: WeekState): Verdict {
  if (call.state !== "live") return "ended";
  if (week !== "open" || call.paidUntil <= now) return "hang up";
  return call.paidUntil - now <= SLICE_MS ? "charge" : "wait";
}

const COLUMNS = "id, user, day, paid_until AS paidUntil, state";

function readCall(db: D1Database, id: string) {
  return db.prepare(`SELECT ${COLUMNS} FROM calls WHERE id = ?`).bind(id).first<Call>();
}

/** Hang up a Realtime call at OpenAI: true once it is over there (hung up now, or already gone). */
async function hangUpAtOpenAI(env: Cloudflare.Env, id: string) {
  try {
    const response = await fetch(`${openai(env)}/realtime/calls/${encodeURIComponent(id)}/hangup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey(env)}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok || response.status === 404) return true;
    console.error("Realtime hangup failed", response.status);
  } catch (error) {
    console.error("Realtime hangup failed", error instanceof Error ? error.name : "UnknownError");
  }
  return false;
}

/**
 * End a call: whoever marks it ended hangs it up, so two sweeps never both do. A hangup that fails (network, 429,
 * 5xx) puts the call back to live, and the next sweep tries again.
 */
async function endCall(env: Cloudflare.Env, id: string) {
  const db = database(env);
  const claimed = await db.prepare("UPDATE calls SET state = 'ended' WHERE id = ? AND state = 'live'").bind(id).run();
  if (!claimed.meta.changes) return;
  if (!(await hangUpAtOpenAI(env, id))) {
    await db.prepare("UPDATE calls SET state = 'live' WHERE id = ? AND state = 'ended'").bind(id).run();
  }
}

/** Hang up every call verdict() says to: run on every request the worker serves (Sites has no Cron Trigger). */
export async function sweep(env: Cloudflare.Env, now = Date.now()) {
  if (!env.DB || !apiKey(env)) return;
  const week = await weekState(env, now);
  const { results } = await database(env).prepare(
    `SELECT ${COLUMNS} FROM calls WHERE state = 'live'` + (week === "open" ? " AND paid_until <= ?" : ""),
  ).bind(...(week === "open" ? [now] : [])).all<Call>();
  await Promise.all(results.filter((call) => verdict(call, now, week) === "hang up").map((call) => endCall(env, call.id)));
}

export type Created = { ok: true; id: string; sdp: string } | { ok: false; status: number; body: { error?: { code?: string } } };

/**
 * Admit a new call for `user`: take one session and its first slice of voice time, then `create` it at OpenAI. The
 * reservations are given back only when OpenAI refused the call or was never reached. The call is recorded before its
 * answer goes back, and the user's earlier calls are hung up: one live call each.
 */
export async function admitCall(
  env: Cloudflare.Env, user: string, create: () => Promise<Created>,
): Promise<{ ok: true; call: Call; sdp: string } | { ok: false; refusal?: Response; failure?: Created }> {
  const session = await reserve(env, user, "sessions", 1);
  if (session instanceof Response) return { ok: false, refusal: session };
  const voice = await reserve(env, user, "voiceSeconds", LIMITS.sliceSeconds, { partial: true });
  if (voice instanceof Response) {
    await release(env, user, "sessions", session);
    return { ok: false, refusal: voice };
  }
  const giveBack = async () => {
    await release(env, user, "sessions", session);
    await release(env, user, "voiceSeconds", voice);
  };
  let created: Created;
  try {
    created = await create();
  } catch (error) {
    // Only a request that never reached OpenAI is given back; one cut off may have started a call we cannot name.
    if (error instanceof NotSent) await giveBack();
    throw error;
  }
  if (!created.ok) {
    await giveBack();
    return { ok: false, failure: created };
  }
  const call: Call = { id: created.id, user, day: singaporeDay(), paidUntil: Date.now() + voice.amount * 1000, state: "live" };
  const db = database(env);
  try {
    await db.prepare("INSERT INTO calls (id, user, day, paid_until, state) VALUES (?, ?, ?, ?, 'live')")
      .bind(call.id, call.user, call.day, call.paidUntil).run();
  } catch (error) {
    await hangUpAtOpenAI(env, call.id);
    throw error;
  }
  const { results } = await db.prepare("SELECT id FROM calls WHERE user = ? AND state = 'live' AND id != ?")
    .bind(user, call.id).all<{ id: string }>();
  await Promise.all(results.map(({ id }) => endCall(env, id)));
  return { ok: true, call, sdp: created.sdp };
}

function paid(call: Call, now: number) {
  return Response.json({ paidSeconds: Math.max(0, Math.floor((call.paidUntil - now) / 1000)) }, { headers: noStore });
}

/**
 * A live call's page reporting in. Only a live call of this user's is paid for, at most one slice at a time, and only
 * when verdict() says so; the answer says how long the call is paid for. A call that is over answers 409, final.
 */
export async function reportIn(env: Cloudflare.Env, user: string, id: unknown) {
  const db = database(env);
  const now = Date.now();
  const call = typeof id === "string" ? await readCall(db, id) : null;
  const over = () => Response.json(
    { error: "This voice call has ended. Tap Retry to start a new one.", code: "call_ended", final: true },
    { status: 409, headers: noStore },
  );
  if (!call || call.user !== user) return over();
  const next = verdict(call, now, await weekState(env, now));
  if (next === "ended") return over();
  if (next === "hang up") {
    await endCall(env, call.id);
    return over();
  }
  if (next === "wait") return paid(call, now);
  // Only the report that moves paid_until on from what was read charges; one sent alongside it waits.
  const extended = { ...call, paidUntil: call.paidUntil + SLICE_MS };
  const moved = await db.prepare("UPDATE calls SET paid_until = ? WHERE id = ? AND state = 'live' AND paid_until = ?")
    .bind(extended.paidUntil, call.id, call.paidUntil).run();
  if (!moved.meta.changes) {
    const latest = await readCall(db, call.id);
    return latest?.state === "live" ? paid(latest, now) : over();
  }
  const charged = await reserve(env, user, "voiceSeconds", LIMITS.sliceSeconds, { partial: true });
  const short = SLICE_MS - (charged instanceof Response ? 0 : charged.amount * 1000);
  if (short) {
    await db.prepare("UPDATE calls SET paid_until = paid_until - ? WHERE id = ?").bind(short, call.id).run();
  }
  return charged instanceof Response ? charged : paid({ ...extended, paidUntil: extended.paidUntil - short }, now);
}
