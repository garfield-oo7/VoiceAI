// The page holds this request open for the lifetime of its OpenAI sideband.
import { CALLS, D1_NOW_MS, expireCall, hangUpAtOpenAI } from "./calls";
import { database } from "./open-week";
import { apiKey, openai } from "./openai";

const IDLE_MS = CALLS.idleEndSeconds * 1000;
const CHECKPOINT_MS = 8_000;
const CONNECT_MS = 5_000;
const SLOT_MS = 100_000;
const ROTATE_AFTER_MS = 20_000;
const activity = new Set([
  "input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped",
  "conversation.item.input_audio_transcription.delta", "response.output_audio.delta", "response.output_text.delta",
  "response.output_audio_transcript.delta", "output_audio_buffer.started", "output_audio_buffer.stopped",
  "response.function_call_arguments.delta",
]);

const reply = (status: number, quiet = false) => new Response(null, {
  status, headers: { "Cache-Control": "no-store", ...(quiet && { "X-Call-End": "standby" }) },
});

function isActivity(data: unknown) {
  if (typeof data !== "string") return false;
  try {
    const event = JSON.parse(data);
    if (event?.type === "conversation.item.input_audio_transcription.completed") {
      return typeof event.transcript === "string" && event.transcript.trim().length > 0;
    }
    if (!activity.has(event?.type)) return false;
    return !event.type.endsWith(".delta") || (typeof event.delta === "string" && event.delta.trim().length > 0);
  } catch {
    return false;
  }
}

type Grant = {
  handoff_ready: number;
  observer_until: number;
  successor_until: number;
  standby_until: number;
  lease_until: number;
};
const grant = `handoff_ready, observer_until, successor_until,
  COALESCE(standby_until, paid_until) AS standby_until, COALESCE(lease_until, paid_until) AS lease_until`;
const recordActivity = `standby_until = MAX(COALESCE(standby_until, paid_until), ?1),
  paid_until = MIN(COALESCE(lease_until, paid_until), MAX(COALESCE(standby_until, paid_until), ?1))`;

async function reserveObserver(db: D1Database, user: string, id: string) {
  const first = await db.prepare(
    `UPDATE calls SET observer_until = ${D1_NOW_MS} + ?1, successor_until = 0, handoff_ready = 0
     WHERE id = ?2 AND user = ?3 AND state = 'live' AND paid_until > ?4
       AND observer_until <= ${D1_NOW_MS} AND successor_until <= ${D1_NOW_MS} RETURNING ${grant}`,
  ).bind(SLOT_MS, id, user, Date.now()).first<Grant>();
  const slot = first ?? await db.prepare(
    `UPDATE calls SET successor_until = ${D1_NOW_MS} + ?1, handoff_ready = 0
     WHERE id = ?2 AND user = ?3 AND state = 'live' AND lease_until > ?4
       AND observer_until BETWEEN ${D1_NOW_MS} + 1 AND ${D1_NOW_MS} + ?5
       AND successor_until <= ${D1_NOW_MS} RETURNING ${grant}`,
  ).bind(SLOT_MS, id, user, Date.now(), SLOT_MS - ROTATE_AFTER_MS).first<Grant>();
  return slot && { slot, owner: Boolean(first) };
}

export async function observeCall(env: Cloudflare.Env, user: string, id: unknown, signal: AbortSignal, ctx: ExecutionContext) {
  // If the page missed its rotation timer, finish the poll and keep its sideband
  // through the replacement handshake within Workers' 30-second waitUntil window.
  const rotation = Promise.withResolvers<Response>();
  const watch = listen(env, user, id, signal, () => {
    ctx.waitUntil(watch);
    rotation.resolve(reply(204));
  });
  return Promise.race([watch, rotation.promise]);
}

async function listen(env: Cloudflare.Env, user: string, id: unknown, signal: AbortSignal, rotate: () => void) {
  if (typeof id !== "string" || !apiKey(env)) return reply(404);
  const db = database(env);
  const reserved = await reserveObserver(db, user, id);
  if (!reserved) return reply(409);
  const { slot } = reserved;
  let owner = reserved.owner;
  const ticket = owner ? slot.observer_until : slot.successor_until;
  let standby = slot.standby_until;
  let lease = slot.lease_until;
  const closesAt = Date.parse(env.OPEN_UNTIL ?? "");
  const closed = new AbortController();
  const done = AbortSignal.any([signal, closed.signal]);
  let wake: (() => void) | undefined;
  let socket: WebSocket | null = null;
  let seen = 0;
  let saved = 0;
  let nextWrite = 0;
  const startedAt = Date.now();
  let tail: ReturnType<typeof setTimeout> | undefined;
  let offered = false;
  let cutoff: ReturnType<typeof setTimeout> | undefined;
  let ending: Promise<boolean> | undefined;
  // The silence timer runs even if a checkpoint is waiting on D1. A message advances
  // standby synchronously, before starting any database work.
  const arm = () => {
    clearTimeout(cutoff);
    if (done.aborted || ending) return;
    cutoff = setTimeout(async () => {
      if (Date.now() < Math.min(standby, closesAt)) return arm();
      if (offered || !owner) {
        // Both sockets can still be open when the old timer fires. Check the fence
        // once, with a bounded wait so a stalled database cannot suppress the cutoff.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const row = await Promise.race([
            db.prepare(`SELECT ${grant} FROM calls WHERE id = ? AND state = 'live'`).bind(id).first<Grant>(),
            new Promise<undefined>(resolve => { timeout = setTimeout(() => resolve(undefined), 200); }),
          ]);
          if (row === null || (row && row.observer_until !== ticket && row.successor_until !== ticket)) return closed.abort();
          if (row) standby = Math.max(standby, row.standby_until);
        } catch {
          // Keep the deadline established by the continuously connected socket.
        } finally {
          clearTimeout(timeout);
        }
        if (done.aborted) return;
        if (Date.now() < Math.min(standby, closesAt)) return arm();
      }
      ending = hangUpAtOpenAI(env, id);
      closed.abort();
    }, Math.max(0, Math.min(standby, closesAt) - Date.now()));
  };
  let remainingQueries = 18;
  async function checkpoint() {
    if (seen === saved) {
      remainingQueries--;
      const row = await db.prepare(`SELECT ${grant} FROM calls WHERE id = ? AND observer_until = ? AND state = 'live'`)
        .bind(id, ticket).first<Grant>();
      if (row?.handoff_ready !== 1) return row;
    }
    remainingQueries--;
    const activityDeadline = seen + IDLE_MS;
    return db.prepare(
      `UPDATE calls SET ${recordActivity},
         handoff_ready = CASE WHEN handoff_ready = 1 THEN 2 ELSE handoff_ready END
       WHERE id = ?2 AND state = 'live' AND observer_until = ?3 RETURNING ${grant}`,
    ).bind(activityDeadline, id, ticket).first<Grant>();
  }
  try {
    const response = await fetch(`${openai(env)}/realtime?call_id=${encodeURIComponent(id)}`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey(env)}` }, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(CONNECT_MS)]),
    });
    socket = response.webSocket;
    if (!socket) {
      await response.body?.cancel();
      return reply(502);
    }
    socket.addEventListener("message", ({ data }) => {
      if (done.aborted || !isActivity(data)) return;
      seen = Date.now();
      standby = Math.max(standby, seen + IDLE_MS);
      if (owner && seen >= nextWrite) wake?.();
    });
    socket.addEventListener("close", () => closed.abort());
    socket.addEventListener("error", () => closed.abort());
    socket.accept();
    // Until the predecessor checkpoints, only a full minute that this new
    // socket actually observed is sufficient to end the call on its own.
    if (!owner) standby = Math.max(standby, Date.now() + IDLE_MS);
    arm();
    let registered = owner;
    let unavailable = false;
    const register = async () => {
      remainingQueries--;
      const result = await db.prepare("UPDATE calls SET handoff_ready = 1 WHERE id = ? AND successor_until = ?")
        .bind(id, ticket).run();
      registered = Boolean(result.meta.changes);
    };
    if (!registered) {
      try { await register(); } catch { unavailable = true; }
    }
    let checkpointAt = Date.now() + CHECKPOINT_MS;
    // Even a stalled replacement or a long D1 outage cannot spend an unlimited
    // number of subrequests. Keep the local cutoff armed through database failures.
    while (!done.aborted && remainingQueries > 0) {
      const now = Date.now();
      const wakeAt = owner ? Math.min(checkpointAt, lease, seen > saved ? nextWrite : Infinity) : Math.min(checkpointAt, now + 2_000);
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          done.removeEventListener("abort", finish);
          wake = undefined;
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, wakeAt - Date.now()));
        wake = finish;
        done.addEventListener("abort", finish, { once: true });
      });
      if (done.aborted) break;
      const writing = seen;
      checkpointAt = Date.now() + CHECKPOINT_MS;
      if (writing > saved) nextWrite = checkpointAt;
      try {
        if (!owner) {
          if (!registered) {
            await register();
            if (!registered) return reply(409);
          }
          remainingQueries--;
          const promoted = await db.prepare(
            `UPDATE calls SET observer_until = successor_until, successor_until = 0, handoff_ready = 0
             WHERE id = ? AND state = 'live' AND successor_until = ? AND
               (observer_until = 0 OR (handoff_ready = 2 AND standby_until > ?))
             RETURNING ${grant}`,
          ).bind(id, ticket, Date.now() + 2 * CHECKPOINT_MS).first<Grant>();
          unavailable = false;
          if (!promoted) continue;
          owner = true;
          standby = Math.max(promoted.standby_until, seen + IDLE_MS);
          lease = promoted.lease_until;
          arm();
        }
        const row = await checkpoint();
        unavailable = false;
        if (done.aborted) break;
        if (!row) return reply(204);
        saved = writing;
        offered = row.handoff_ready === 2;
        if (!tail && Date.now() - startedAt >= 68_000 && !done.aborted) {
          rotate();
          tail = setTimeout(() => closed.abort(), 24_000);
        }
        lease = row.lease_until;
        if (lease <= Date.now()) {
          remainingQueries -= 3;
          if (await expireCall(env, id, Date.now())) return reply(410);
          // A competing heartbeat renewed this lease while the checkpoint was returning.
          lease = checkpointAt;
        }
      } catch {
        // A failed SQL read cannot tell us whether a heartbeat arrived. The
        // sideband can still establish silence and the end of the open week.
        unavailable = true;
        lease = Math.max(lease, checkpointAt);
      }
    }
    if (!done.aborted && (owner || unavailable)) {
      // With D1 down, a replacement cannot acquire the call. Keep the only
      // working socket and its independent silence timer until the call is over.
      offered = true;
      await new Promise<void>(resolve => done.addEventListener("abort", () => resolve(), { once: true }));
    }
    if (ending) {
      const ended = await ending;
      try {
        await db.prepare("UPDATE calls SET state = ?, paid_until = 0 WHERE id = ? AND state = 'live'")
          .bind(ended ? "ended" : "ending", id).run();
      } catch {
        // An expired row can be reconciled once D1 recovers. OpenAI treats an absent call as ended.
      }
      return reply(ended ? 410 : 503, ended && standby <= closesAt);
    }
    return reply(503);
  } finally {
    clearTimeout(cutoff);
    clearTimeout(tail);
    closed.abort();
    socket?.close(1000, "Observer finished");
    // The last pending event and the slot release are one write. A replacement
    // that sees observer_until = 0 can safely inherit this checkpoint.
    try {
      if (owner) {
        await db.prepare(
          `UPDATE calls SET observer_until = 0, ${recordActivity}
           WHERE id = ?2 AND observer_until = ?3 AND state = 'live'`,
        ).bind(seen + IDLE_MS, id, ticket).run();
      } else {
        await db.prepare("UPDATE calls SET successor_until = 0, handoff_ready = 0 WHERE id = ? AND successor_until = ?")
          .bind(id, ticket).run();
      }
    } catch {
      // The D1 slot expires if this invocation cannot release it.
    }
  }
}
