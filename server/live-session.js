import { MEMORY_POLICY, memoryMessage, RECALL_TOOL } from "./chat-memory.js";
import { OPENAI_API } from "../site/lib/assistant.mjs";
import { LIVE_MODEL, liveOffer } from "../site/lib/live-options.mjs";

export async function negotiateLive(principal, body, interviewFor, upstream = fetch) {
  if (principal.kind !== "owner") return { status: 403, body: { error: "Live requires an owner session." } };
  if (body.liveBeta !== true || body.pushToTalk !== false || typeof body.sdp !== "string" ||
      !body.sdp.startsWith("v=0") || body.sdp.length > 16000) {
    return { status: 400, body: { error: "Invalid Live offer." } };
  }
  const key = principal.env.OPENAI_API_KEY?.trim();
  if (!key) return { status: 503, body: { error: "Voice isn't set up on this server yet." } };
  try {
    const interview = body.bookId && await interviewFor(body.bookId);
    const memory = body.chatMemory === true ? memoryMessage(body.memory) : null;
    const offer = liveOffer(body, interview, memory);
    if (body.chatMemory === true) {
      const session = offer.session;
      session.instructions += MEMORY_POLICY;
      session.delegation.responses.instructions += MEMORY_POLICY;
      session.delegation.responses.tools.push(RECALL_TOOL);
    }
    const response = await upstream(OPENAI_API + "/live/sessions", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(offer), signal: AbortSignal.timeout(15000),
    });
    const answer = await response.json();
    if (response.ok && typeof answer.session?.id === "string" && answer.session.id &&
        answer.transport?.type === "webrtc" && typeof answer.transport.sdp === "string" && answer.transport.sdp.startsWith("v=0")) {
      return { status: 200, body: { kind: "live", model: LIVE_MODEL, call: answer.session.id, sdp: answer.transport.sdp } };
    }
    console.warn("Live session request failed.", response.status, answer.error?.code);
  } catch (error) {
    console.warn("Live session request failed.", error.name);
  }
  return { status: 502, body: { error: "Could not start Live. Try again or turn off Live (beta)." } };
}
