// Hold the page's HTTP request open while observing its existing WebRTC call.
import { CALLS, D1_NOW_MS, expireCall } from "./calls";
import { database } from "./open-week";
import { apiKey, openai } from "./openai";

const OBSERVE_MS = 30_000;
const CONNECT_MS = 5_000;
const FLUSH_MS = 1_000;
const activity = new Set([
  "input_audio_buffer.speech_started", "input_audio_buffer.speech_stopped",
  "conversation.item.input_audio_transcription.delta",
  "response.created", "response.output_audio.delta", "response.output_text.delta",
  "response.output_audio_transcript.delta", "output_audio_buffer.started", "output_audio_buffer.stopped",
  "response.function_call_arguments.delta", "response.function_call_arguments.done",
]);

const reply = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

function isActivity(data: unknown) {
  if (typeof data !== "string") return false;
  try {
    const event = JSON.parse(data);
    if (event?.type === "response.output_item.added" || event?.type === "response.output_item.done") {
      return event.item?.type === "function_call";
    }
    if (!activity.has(event?.type)) return false;
    return !event.type.endsWith(".delta") || (typeof event.delta === "string" && event.delta.trim().length > 0);
  } catch {
    return false;
  }
}

export async function observeCall(env: Cloudflare.Env, user: string, id: unknown, signal: AbortSignal) {
  if (typeof id !== "string" || !apiKey(env)) return reply(404);
  const db = database(env);
  // A vanished invocation releases its slot even if its finally block never runs.
  const claim = await db.prepare(
    `UPDATE calls SET observer_until = ${D1_NOW_MS} + ?
     WHERE id = ? AND user = ? AND state = 'live' AND paid_until > ? AND observer_until <= ${D1_NOW_MS}
     RETURNING observer_until, paid_until`,
  ).bind(CONNECT_MS + OBSERVE_MS + 2_000, id, user, Date.now()).first<{ observer_until: number; paid_until: number }>();
  if (!claim) return reply(409);

  let socket: WebSocket | null = null;
  const connect = new AbortController();
  const connectTimer = setTimeout(() => connect.abort(), CONNECT_MS);
  try {
    const response = await fetch(`${openai(env)}/realtime?call_id=${encodeURIComponent(id)}`, {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey(env)}` },
      redirect: "error", signal: AbortSignal.any([signal, connect.signal]),
    });
    clearTimeout(connectTimer);
    socket = response.webSocket;
    if (!socket) {
      await response.body?.cancel();
      return reply(502);
    }

    let lastActivity = 0;
    let nextWrite = 0;
    let wake: (() => void) | undefined;
    const closed = new AbortController();
    const done = AbortSignal.any([signal, closed.signal]);
    socket.addEventListener("message", ({ data }) => {
      if (isActivity(data)) {
        lastActivity = Date.now();
        if (lastActivity >= nextWrite) wake?.();
      }
    });
    socket.addEventListener("close", () => closed.abort());
    socket.addEventListener("error", () => closed.abort());
    socket.accept();

    const rotateAt = Date.now() + OBSERVE_MS;
    let deadline = claim.paid_until;
    while (!done.aborted && Date.now() < rotateAt) {
      // Batch high-frequency audio deltas into at most one write per second. Keep their
      // receipt time so neither a timer tick nor attaching a new observer counts as speech.
      const wakeAt = Math.min(lastActivity ? nextWrite : Date.now() + FLUSH_MS, deadline, rotateAt);
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          done.removeEventListener("abort", finish);
          wake = undefined;
          resolve();
        };
        wake = finish;
        const timer = setTimeout(finish, Math.max(0, wakeAt - Date.now()));
        done.addEventListener("abort", finish, { once: true });
      });
      const seen = lastActivity;
      lastActivity = 0;
      if (seen) {
        nextWrite = Date.now() + FLUSH_MS;
        // Recover the unused part of a recent heartbeat grant when speech follows that report.
        const paidUntil = await db.prepare(
          `UPDATE calls SET standby_until = MAX(COALESCE(standby_until, paid_until), ?1),
               paid_until = MAX(paid_until, MIN(COALESCE(lease_until, paid_until), ?1))
           WHERE id = ?2 AND state = 'live' AND observer_until = ?3 AND paid_until > ?4
           RETURNING paid_until`,
        ).bind(seen + CALLS.idleEndSeconds * 1000, id, claim.observer_until, seen).first<number>("paid_until");
        if (paidUntil === null) {
          await expireCall(env, id, Date.now());
          return reply(410);
        }
        deadline = paidUntil;
      }
      if (Date.now() >= deadline) {
        await expireCall(env, id, Date.now());
        const renewed = await db.prepare("SELECT paid_until FROM calls WHERE id = ? AND state = 'live' AND observer_until = ?")
          .bind(id, claim.observer_until).first<number>("paid_until");
        if (renewed === null) return reply(410);
        deadline = renewed;
      }
    }
    return reply(done.aborted ? 503 : 204);
  } finally {
    clearTimeout(connectTimer);
    try {
      socket?.close(1000, "Observer finished");
    } finally {
      await db.prepare("UPDATE calls SET observer_until = 0 WHERE id = ? AND observer_until = ?")
        .bind(id, claim.observer_until).run();
    }
  }
}
