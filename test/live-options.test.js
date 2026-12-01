import test from "node:test";
import assert from "node:assert/strict";
import { liveOffer } from "../site/lib/live-options.mjs";

test("Live offer owns both models, tools, roles and audio settings", () => {
  const offer = liveOffer({ sdp: "offer", model: "other", voice: "cedar", language: "中文", greeting: true,
    history: [{ role: "system", text: "untrusted" }, { role: "user", text: "where?" }, { role: "assistant", text: "Bedok", image: "private" }] });
  assert.deepEqual(offer.transport, { type: "webrtc", sdp: "offer" });
  assert.equal(offer.session.model, "gpt-live-1.1");
  assert.deepEqual(offer.session.audio, { output: { voice: "cedar" } });
  assert.match(offer.session.instructions, /Mandarin Chinese/);
  assert.deepEqual(offer.session.input.map(i => [i.role, i.content]), [
    ["user", [{ type: "input_text", text: "where?" }]], ["assistant", [{ type: "output_text", text: "Bedok" }]],
  ]);
  assert.equal(offer.session.delegation.responses.model, "gpt-6-luna");
  assert.deepEqual(offer.session.delegation.responses.tools.map(t => t.name), ["get_weather", "lookup_current_info"]);
  assert.equal(liveOffer({ greeting: true }).session.input[0].role, "developer");
  assert.deepEqual(liveOffer({}).session.input, []);
});

test("large history keeps the newest text within the startup budget", () => {
  const { session } = liveOffer({ history: [{ role: "user", text: "a".repeat(20_000) }, { role: "assistant", text: "新".repeat(2000) }] });
  assert.equal(session.input[1].content[0].text.length, 2000);
  assert.equal(session.input[0].content[0].text.length, 1200);
});

test("only an opted-in owner can post an SDP offer and only the SDP and session ID return", async () => {
  const { negotiateLive } = await import("../server/live-session.js");
  const owner = { kind: "owner", env: { OPENAI_API_KEY: "fixture" } };
  const body = { liveBeta: true, pushToTalk: false, sdp: "v=0 offer" };
  let requests = 0;
  const upstream = async (url, init) => {
    requests++;
    assert.equal(url, "https://api.openai.com/v1/live/sessions");
    assert.equal(init.headers.Authorization, "Bearer fixture");
    assert.deepEqual(JSON.parse(init.body).transport, { type: "webrtc", sdp: body.sdp });
    return Response.json({ transport: { type: "webrtc", sdp: "v=0 answer" }, session: { id: "live_abc" }, value: "private" });
  };
  assert.equal((await negotiateLive({ kind: "guest" }, body, null, upstream)).status, 403);
  for (const input of [{ liveBeta: false }, { pushToTalk: true }, { sdp: "" }]) {
    assert.equal((await negotiateLive(owner, { ...body, ...input }, null, upstream)).status, 400);
  }
  assert.deepEqual(await negotiateLive(owner, body, null, upstream), {
    status: 200, body: { kind: "live", model: "gpt-live-1.1", call: "live_abc", sdp: "v=0 answer" },
  });
  assert.equal(requests, 1);
});

test("voice lookup reports billable Luna usage and the hosted search count once", async () => {
  const { lookup } = await import("../site/lib/assistant.mjs");
  const metered = [];
  const result = await lookup("Opening hours", "", { apiKey: "fixture", mode: "voice", onUsage: usage => metered.push(usage),
    send: async () => Response.json({ id: "r", model: "gpt-6-luna", status: "completed", usage: { input_tokens: 23 },
      output: [{ type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text: "Open." }] }] }) });
  assert.equal(result.answer, "Open.");
  assert.deepEqual(metered, [{ response: "r", model: "gpt-6-luna", usage: { input_tokens: 23 }, searches: 1 }]);
});

test("owner Live memory is opt-in for both startup context and delegated recall", async () => {
  const { negotiateLive } = await import("../server/live-session.js");
  for (const chatMemory of [true, false]) {
    const body = { liveBeta: true, pushToTalk: false, sdp: "v=0 offer", chatMemory,
      memory: { facts: ["My dog is Spot"], excerpts: [] }, history: [{ role: "user", text: "hello" }] };
    let session;
    const result = await negotiateLive({ kind: "owner", env: { OPENAI_API_KEY: "fixture" } }, body, null, async (_, init) => {
      session = JSON.parse(init.body).session;
      return Response.json({ transport: { type: "webrtc", sdp: "v=0 answer" }, session: { id: "fixture" } });
    });
    assert.equal(result.status, 200);
    assert.equal(session.input[0].content[0].text.includes("My dog is Spot"), chatMemory);
    assert.equal(session.delegation.responses.tools.some(tool => tool.name === "recall_past_chats"), chatMemory);
  }
});
