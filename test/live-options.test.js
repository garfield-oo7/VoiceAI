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
