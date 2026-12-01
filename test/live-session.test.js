import test from "node:test";
import assert from "node:assert/strict";
import { effectiveOptions, LiveSession, LIVE_MODEL } from "../web/live/live-session.js";

function harness(execute = async () => ({ answer: "rain" })) {
  const sent = [], captions = [], usage = [];
  const channel = { readyState: "open", send: s => sent.push(JSON.parse(s)) };
  const send = e => channel.send(JSON.stringify(e));
  const session = new LiveSession({ execute, send, respond: () => {
    const id = String(sent.length); send({ type: "response.create", event_id: id }); return id;
  }, changed() {}, usage: (...u) => usage.push(u), sources() {}, error() {},
  caption: g => captions.push([g.role, g.published]) });
  return { sent, session, captions, usage };
}
const nested = (session, event) => session.receive({ type: "response.event", event });
const tick = () => new Promise(resolve => setImmediate(resolve));

test("model selection keeps existing tier until the owner enables Live", () => {
  const options = { model: "gpt-realtime-2.1-mini", pushToTalk: false };
  assert.equal(effectiveOptions(options, false, false), options);
  assert.equal(effectiveOptions(options, true, false).model, LIVE_MODEL);
  assert.equal(effectiveOptions(options, true, true).model, "gpt-realtime-2.1");
  assert.equal(effectiveOptions({ ...options, pushToTalk: true }, true, false).model, "gpt-realtime-2.1");
});

test("startup gate, overlapping captions, audible playback, mute and graceful close", async () => {
  const { session: s, sent, captions } = harness();
  s.mute(true);
  assert.deepEqual(sent, []);
  s.receive({ type: "session.started" }, 0);
  s.mute(true);
  s.receive({ type: "session.input_audio.muted", client_event_id: sent[0].event_id });
  assert.equal(s.muteId, null);
  s.receive({ type: "session.output_transcript.delta", delta: "Hello", start_ms: 20 }, 50);
  s.receive({ type: "session.input_transcript.delta", delta: "Bedok", start_ms: 30 }, 55);
  assert.deepEqual(captions, [["user", "Bedok"]]);
  s.sample({ mic: 0, remote: 0.03, audible: true }, 60);
  assert.equal(s.speaking, true);
  assert.deepEqual(captions.at(-1), ["assistant", "Hello"]);
  assert.equal(s.boundary(500), false);
  assert.equal(s.boundary(1010), true);
  const closed = s.close();
  assert.equal(sent.at(-1).type, "session.close");
  const event = { type: "session.closed", usage: { seconds: 12 } };
  s.receive(event);
  assert.equal(await closed, event);
});

test("two function results drain before one continuation, including replayed events", async () => {
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  const { session: s, sent, usage } = harness(async (_, item) => item.name === "weather" ? slow : { error: "unknown" });
  s.receive({ type: "session.started" }, 0);
  nested(s, { type: "response.created", response: { id: "r1" } });
  for (const name of ["weather", "lookup", "weather"]) nested(s, { type: "response.output_item.done", response_id: "r1",
    item: { type: "function_call", call_id: name, name } });
  const done = { type: "response.completed", response: { id: "r1", usage: { total_tokens: 3 } } };
  nested(s, done);
  await tick();
  assert.equal(s.jobs.busy, true);
  assert.deepEqual(sent, []);
  release({ answer: "rain" });
  await tick();
  assert.deepEqual(sent.map(e => e.type), ["response.item.create", "response.item.create", "response.create"]);
  assert.deepEqual(JSON.parse(sent[0].item.output), { answer: "rain" });
  assert.deepEqual(usage, [["r1", { total_tokens: 3 }]]);
  nested(s, done);
  assert.equal(sent.length, 3);
  assert.equal(s.jobs.busy, true);
  nested(s, { type: "response.created", response: { id: "r2" } });
  nested(s, { type: "response.completed", response: { id: "r2" } });
  assert.equal(s.jobs.busy, false);
});

test("hand-off waits for speech, a reply and quiet; Stop suppresses unheard text", () => {
  const { session: s, captions } = harness();
  s.receive({ type: "session.started" }, 0);
  s.sample({ mic: 0.04, remote: 0, audible: true }, 500);
  s.receive({ type: "session.input_transcript.delta", delta: "What's the weather?" }, 600);
  assert.equal(s.boundary(2400), false);
  s.sample({ mic: 0, remote: 0.03, audible: true }, 3000);
  assert.equal(s.boundary(3200), false);
  s.interrupt(3400);
  s.receive({ type: "session.output_transcript.delta", delta: "Unheard" }, 3500);
  s.sample({ mic: 0, remote: 0, audible: false }, 5000);
  assert.equal(s.boundary(5000), true);
  assert.deepEqual(captions, [["user", "What's the weather?"]]);
});

test("a stopped job returns one cancellation and discards its late result", async () => {
  let resolve;
  const { session: s, sent } = harness(() => new Promise(done => { resolve = done; }));
  s.receive({ type: "session.started" });
  s.receive({ type: "session.delegation.created", offset_ms: 200, delegation: { id: "d", response_id: "r" } });
  s.receive({ type: "response.event", delegation_id: "d", event: {
    type: "response.output_item.added", item: { id: "i", type: "function_call" },
  } });
  nested(s, { type: "response.output_item.done", item: { id: "i", type: "function_call", call_id: "c" } });
  nested(s, { type: "response.completed", response: { id: "r" } });
  await tick();
  s.interrupt();
  resolve({ answer: "obsolete" });
  await tick();
  assert.deepEqual(sent.filter(e => e.item).map(e => JSON.parse(e.item.output)), [{ error: "cancelled" }]);
  assert.equal(sent.filter(e => e.type === "response.create").length, 1);
});

test("Stop excludes timed output ahead of playback, and close timeout releases the peer", async () => {
  const { session: s, captions } = harness();
  s.receive({ type: "session.started" }, 0);
  s.sample({ mic: 0, remote: 0.1, audible: true }, 400);
  s.receive({ type: "session.output_transcript.delta", start_ms: 0, end_ms: 390, delta: "Heard." }, 420);
  s.receive({ type: "session.output_transcript.delta", start_ms: 450, end_ms: 1500, delta: " Still queued." }, 425);
  s.interrupt(430);
  s.sample({ mic: 0, remote: 0, audible: false }, 2000);
  assert.deepEqual(captions, [["assistant", "Heard."]]);
  assert.equal(await s.close(1), null);
});
