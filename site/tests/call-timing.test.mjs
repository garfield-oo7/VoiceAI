// Run from site with node --test tests/call-timing.test.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `export { startSession, heartbeat } from "./worker/live-routes";
      export { serverRoute } from "./worker/routes";
      export { hangUp, scheduleSweep } from "./worker/calls";`,
    resolveDir: import.meta.dirname + "/..",
  },
  bundle: true, write: false, format: "esm", define: { "import.meta.env.DEV": "false" },
});
const { startSession, heartbeat, hangUp, scheduleSweep, serverRoute } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function fixture(t, afterWrite = () => {}, beforeQuery, clock = false) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const dir = new URL("../drizzle/", import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
  }
  db.function("fixture_now", () => Date.now());
  const prepare = (sql, args = []) => {
    const statement = () => db.prepare(clock ? sql.replaceAll("CAST(unixepoch('subsec') * 1000 AS INTEGER)", "fixture_now()") : sql);
    return {
      bind: (...values) => prepare(sql, values),
      async first(column) {
        await beforeQuery?.(sql);
        const row = statement().get(...args);
        if (sql.startsWith("UPDATE")) afterWrite();
        return column ? row?.[column] ?? null : row ?? null;
      },
      async all() {
        await beforeQuery?.(sql);
        return { results: statement().all(...args) };
      },
      async run() {
        await beforeQuery?.(sql);
        const { changes } = statement().run(...args);
        afterWrite();
        return { meta: { changes } };
      },
    };
  };
  const env = { DB: { prepare }, OPEN_UNTIL: "2099-01-01T00:00:00Z", OPENAI_API_KEY: "mock" };
  return { db, env };
}

const request = body => new Request("https://site.test", {
  method: "POST", body: JSON.stringify({ callVersion: 2, ...body }),
});

for (const delay of [0, 1]) {
  test(`creation and capped renewal round down with ${delay} ms elapsed before the answer`, async t => {
    let now = Date.UTC(2026, 11, 1);
    t.mock.method(Date, "now", () => now);
    t.mock.method(globalThis, "fetch", () => new Response("v=0", {
      status: 201, headers: { Location: "/v1/realtime/calls/call1" },
    }));
    const { db, env } = fixture(t, () => { now += delay; });
    const deadline = () => db.prepare("SELECT paid_until FROM calls WHERE id = 'call1'").get().paid_until;
    const expected = Math.floor((60_000 - delay) / 1000);
    const start = now;
    const created = await startSession(request({ sdp: "v=0" }), env, "visitor");
    assert.equal((await created.json()).paidSeconds, expected);
    assert.equal(deadline(), start + 60_000);

    now = start + 30_000;
    const renewed = await heartbeat(request({ call: "call1" }), env, "visitor");
    assert.equal((await renewed.json()).paidSeconds, Math.floor((30_000 - delay) / 1000));
    assert.equal(deadline(), start + 60_000);
  });
}

test("a fast Worker leaves an in-flight hangup with its claimant", async t => {
  const { db, env } = fixture(t);
  db.exec("INSERT INTO calls (id, user, day, paid_until, state) VALUES ('call1', 'visitor', '', 0, 'live')");
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let attempts = 0;
  t.mock.method(globalThis, "fetch", () => {
    started.resolve();
    return ++attempts === 1 ? finish.promise : new Response(null);
  });
  const pending = [];
  const ctx = { waitUntil: promise => pending.push(promise) };
  try {
    await hangUp(env, "visitor", "call1", ctx);
    await started.promise;
    const ahead = Date.now() + 60_000;
    t.mock.method(Date, "now", () => ahead);
    const sweep = [];
    scheduleSweep(env, { waitUntil: promise => sweep.push(promise) });
    await Promise.all(sweep);
    assert.equal(attempts, 1);
    assert.equal(db.prepare("SELECT state FROM calls WHERE id = 'call1'").get().state, "ending");
  } finally {
    finish.resolve(new Response(null));
    await Promise.all(pending);
  }
  assert.equal(db.prepare("SELECT state FROM calls WHERE id = 'call1'").get().state, "ended");
});

const settle = () => new Promise(resolve => setImmediate(resolve));

function observedCall(t, controls = {}) {
  const start = Date.UTC(2026, 11, 1);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
  const { env, db } = fixture(t, undefined, sql => controls.query?.(sql), true);
  const sockets = [];
  const active = new Set();
  const hangups = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    controls.fetch?.(url);
    if (url.endsWith("/calls")) return new Response("v=0", { headers: { Location: "/v1/realtime/calls/call1" } });
    if (url.endsWith("/calls/call1/hangup")) {
      hangups.push(Date.now() - start);
      return new Response(null);
    }
    if (url.endsWith("/hangup")) return new Response(null);
    assert.equal(url, "https://api.openai.com/v1/realtime?call_id=call1");
    assert.equal(init.headers.Upgrade, "websocket");
    assert.equal(init.headers.Authorization, "Bearer mock");
    const socket = new EventTarget();
    socket.accept = () => { sockets.push(socket); active.add(socket); };
    socket.close = () => { active.delete(socket); socket.dispatchEvent(new Event("close")); };
    return controls.connect ? controls.connect.then(() => ({ webSocket: socket })) : { webSocket: socket };
  });
  const background = [];
  const ctx = { waitUntil: promise => background.push(promise) };
  const observe = (signal, user = "visitor", origin = "https://site.test") => serverRoute(
    new Request("https://site.test/session/observe", {
      method: "POST", signal, body: JSON.stringify({ call: "call1" }),
      headers: { origin, "Content-Type": "application/json", "oai-authenticated-user-id": user },
    }), env, ctx,
  );
  return {
    sockets, hangups, observe, db, env, ctx, background,
    start: () => startSession(request({ sdp: "v=0" }), env, "visitor"),
    report: () => heartbeat(request({ call: "call1" }), env, "visitor"),
    state: () => db.prepare("SELECT state FROM calls").get().state,
    event(type, fields = {}) {
      for (const socket of active) socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type, ...fields }) }));
      return active.size;
    },
    async advance(ms) {
      while (ms > 0) {
        const step = Math.min(1000, ms);
        t.mock.timers.tick(step);
        await settle();
        ms -= step;
      }
    },
  };
}

test("silent calls expire at 60 seconds with regular reports and a connected observer", async t => {
  const call = observedCall(t);
  await call.start();
  const watching = call.observe();
  await settle();
  for (let n = 0; n < 6; n++) {
    call.event("session.updated");
    call.event("conversation.item.input_audio_transcription.delta", { delta: " " });
    await call.advance(10_000);
    await call.report();
  }
  assert.equal((await watching).status, 410);
  assert.equal(call.state(), "ended");
  assert.deepEqual(call.hangups, [60_000]);
});

test("verified turns keep one call live across observer rotations, then a dropped observer fails closed", async t => {
  const call = observedCall(t);
  await call.start();
  assert.equal((await call.observe(undefined, "")).status, 401);
  assert.equal((await call.observe(undefined, "another visitor")).status, 409);
  assert.equal((await call.observe(undefined, "visitor", "https://elsewhere.test")).status, 403);
  assert.equal(call.sockets.length, 0);

  const turns = ["input_audio_buffer.speech_started", "response.output_text.delta", "response.output_audio.delta",
    "response.function_call_arguments.delta", "output_audio_buffer.stopped"];
  const abort = new AbortController();
  let previous;
  for (let turn = 0; turn < 60; turn++) {
    const watching = call.observe(abort.signal);
    await settle();
    assert.equal((await call.observe()).status, 409);
    await call.advance(20_000);
    assert.equal(call.event(turns[turn % turns.length], { delta: "AQI=" }), 1);
    await call.advance(1_000);
    // The lease may briefly reflect the previous coalesced checkpoint.
    assert.equal((await call.report()).status, 200);
    await call.advance(9_000);
    if (previous) assert.equal((await previous).status, 204);
    previous = watching;
  }
  abort.abort();
  await previous;
  assert.equal(call.state(), "live");
  assert.deepEqual(call.hangups, []);

  const lost = call.observe();
  await settle();
  call.sockets.at(-1).close();
  assert.equal((await lost).status, 503);
  // Reattaching exposes no browser-supplied activity. Aborting a held HTTP request releases its slot.
  const controller = new AbortController();
  const reattached = call.observe(controller.signal);
  await settle();
  controller.abort();
  assert.equal((await reattached).status, 503);
  for (let i = 0; i < 4; i++) {
    await call.advance(10_000);
    assert.equal((await call.report()).status, 200);
  }
  await call.advance(10_000);
  assert.equal((await call.report()).status, 409);
  assert.equal(call.state(), "ended");
  assert.deepEqual(call.hangups, [1_850_000]); // Last verified event at 1,790 s.
});

test("activity alone cannot extend the connection lease", async t => {
  const call = observedCall(t);
  await call.start();
  const watching = call.observe();
  await settle();
  for (let segment = 0; segment < 2; segment++) {
    await call.advance(29_000);
    call.event("response.output_audio_transcript.delta", { delta: "hello" });
    await call.advance(1_000);
  }
  assert.equal((await watching).status, 410);
  assert.deepEqual(call.hangups, [60_000]);
});

test("speech following a report can use its remaining connection lease", async t => {
  const call = observedCall(t);
  await call.start();
  await call.advance(40_000);
  assert.equal((await (await call.report()).json()).paidSeconds, 20);
  const abort = new AbortController();
  const watching = call.observe(abort.signal);
  await settle();
  await call.advance(19_000);
  call.event("input_audio_buffer.speech_started");
  await settle();
  await call.advance(11_000);
  abort.abort();
  await watching;
  // The heartbeat at 40 s and speech at 59 s overlapped through 100 s.
  assert.equal(call.state(), "live");
  assert.equal((await (await call.report()).json()).paidSeconds, 49);
  assert.deepEqual(call.hangups, []);
});

test("a pre-observer call keeps its existing grant through migration", async t => {
  const { env, db } = fixture(t);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  db.prepare("INSERT INTO calls (id, user, day, paid_until, state) VALUES ('old', 'visitor', '', ?, 'live')")
    .run(now + 8_000);
  const result = await heartbeat(request({ call: "old" }), env, "visitor");
  assert.equal((await result.json()).paidSeconds, 8);
});

test("a cached page without observer support gets the reload prompt before opening a call", async t => {
  const { env } = fixture(t);
  const upstream = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected paid request"));
  const response = await startSession(request({ sdp: "v=0", callVersion: 1 }), env, "visitor");
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "reload_required");
  assert.equal(upstream.mock.callCount(), 0);
});

test("empty responses leave the original standby deadline in place", async t => {
  const call = observedCall(t);
  await call.start();
  const abort = new AbortController();
  const watch = call.observe(abort.signal);
  await settle();
  await call.advance(20_000);
  call.event("response.created");
  call.event("response.done");
  await settle();
  assert.equal((await (await call.report()).json()).paidSeconds, 40);
  abort.abort();
  await watch;
});

test("an existing observer hears speech while its successor upgrades", async t => {
  const controls = {};
  const call = observedCall(t, controls);
  await call.start();
  const abort = new AbortController();
  const first = call.observe(abort.signal);
  await settle();
  await call.advance(2_000);
  call.event("output_audio_buffer.stopped");
  await settle();
  await call.advance(43_000);
  await call.report();
  await call.advance(13_000);
  const upgrade = Promise.withResolvers();
  controls.connect = upgrade.promise;
  const next = call.observe(abort.signal);
  await settle();
  await call.advance(3_000);
  assert.equal(call.event("input_audio_buffer.speech_started"), 1);
  await settle();
  await call.advance(1_000);
  assert.equal((await call.report()).status, 200);
  assert.deepEqual(call.hangups, []);
  upgrade.resolve();
  await settle();
  assert.equal(call.event("session.updated"), 2);
  await call.advance(20_000);
  assert.equal((await first).status, 204);
  assert.equal(call.event("session.updated"), 1);
  await call.advance(38_999);
  assert.equal(call.state(), "live");
  await call.advance(1);
  assert.equal((await next).status, 410);
  assert.deepEqual(call.hangups, [121_000]);
});

test("a sweep and heartbeat defer to the observer's in-flight activity", async t => {
  const controls = {};
  const call = observedCall(t, controls);
  await call.start();
  await call.advance(40_000);
  await call.report();
  const abort = new AbortController();
  const watch = call.observe(abort.signal);
  await settle();
  const write = Promise.withResolvers();
  let writing = false;
  controls.query = sql => {
    if (sql.startsWith("UPDATE calls SET standby_until")) { writing = true; return write.promise; }
  };
  await call.advance(19_800);
  call.event("input_audio_buffer.speech_started");
  await settle();
  assert.ok(writing, "the activity write is in flight before expiry");
  await call.advance(200);
  const pending = [];
  scheduleSweep(call.env, { waitUntil: p => pending.push(p) });
  assert.equal((await call.report()).status, 200);
  await Promise.all(pending);
  assert.deepEqual(call.hangups, []);
  write.resolve();
  await settle();
  abort.abort();
  await watch;
});

test("a connected observer enforces quiet without D1 or another request", async t => {
  const controls = {};
  const call = observedCall(t, controls);
  await call.start();
  await call.advance(40_000);
  await call.report();
  const watch = call.observe();
  await settle();
  controls.query = () => { throw Error("D1 unavailable"); };
  await call.advance(20_000);
  assert.deepEqual(call.hangups, [60_000]);
  assert.equal((await watch).status, 410);
});

test("two rotations in a quiet minute send one upstream hangup", async t => {
  const call = observedCall(t);
  await call.start();
  const abort = new AbortController();
  const observers = [];
  for (let i = 0; i < 3; i++) {
    observers.push(call.observe(abort.signal));
    await settle();
    await call.advance(i < 2 ? 25_000 : 10_000);
    await call.report();
  }
  abort.abort();
  await Promise.all(observers);
  assert.deepEqual(call.hangups, [60_000]);
});

test("D1 outage during speech refuses admission and keeps the incumbent until silence", async t => {
  const controls = {};
  const call = observedCall(t, controls);
  await call.start();
  const watch = call.observe();
  await settle();
  await call.advance(24_000);
  controls.query = () => { throw Error("D1 unavailable"); };
  const requests = [];
  controls.fetch = url => requests.push(url);
  const response = await serverRoute(new Request("https://site.test/session", {
    method: "POST", body: JSON.stringify({ callVersion: 2, sdp: "v=0" }),
    headers: { origin: "https://site.test", "Content-Type": "application/json", "oai-authenticated-user-id": "visitor" },
  }), call.env, call.ctx);
  assert.equal(response.status, 503);
  assert.deepEqual(requests, []);
  for (let i = 0; i < 20; i++) {
    await call.advance(8_000);
    assert.equal(call.event("response.output_audio.delta", { delta: "AQI=" }), 1);
    await settle();
  }
  await call.advance(59_999);
  assert.deepEqual(call.hangups, []);
  await call.advance(1);
  assert.equal((await watch).status, 410);
  assert.deepEqual(call.hangups, [244_000]);
});

test("a busy observer and a backlog fit in a single Free invocation", async t => {
  const controls = {};
  const call = observedCall(t, controls);
  await call.start();
  const insert = call.db.prepare("INSERT INTO calls (id, user, day, paid_until, state) VALUES (?, 'other', '', 0, 'live')");
  for (let n = 0; n < 80; n++) insert.run("expired-" + n);
  let queries = 0;
  let writes = 0;
  let upstream = 0;
  controls.query = sql => { queries++; if (sql.startsWith("UPDATE calls SET standby_until")) writes++; };
  controls.fetch = () => { upstream++; };
  const abort = new AbortController();
  scheduleSweep(call.env, call.ctx);
  const watch = call.observe(abort.signal);
  await settle();
  for (let i = 0; i < 30; i++) {
    await call.advance(1000);
    for (let n = 0; n < 20; n++) call.event("response.output_audio.delta", { delta: "A".repeat(3200) });
    await settle();
  }
  abort.abort();
  await watch;
  await Promise.all(call.background);
  assert.deepEqual(call.hangups, []);
  assert.equal(call.db.prepare("SELECT count(*) AS n FROM calls WHERE state = 'ended'").get().n, 2);
  assert.ok(writes > 0 && writes <= 4);
  assert.equal(upstream, 3);
  assert.ok(queries + upstream < 30);
  console.log(`30 seconds, 600 audio deltas, 80 expired calls: ${queries} D1 queries, ${writes} activity writes, ${upstream} OpenAI subrequests, ${queries + upstream} combined.`);
});

test("an attached successor keeps observing when D1 fails and its predecessor disconnects", async t => {
  const controls = {};
  const call = observedCall(t, controls);
  await call.start();
  const old = new AbortController();
  const first = call.observe(old.signal);
  await settle();
  await call.advance(25_000);
  const second = call.observe();
  await settle();
  assert.equal(call.event("session.updated"), 2);
  controls.query = () => { throw Error("D1 unavailable during handoff"); };
  old.abort();
  await first;
  await call.advance(30_000);
  assert.equal(call.event("input_audio_buffer.speech_started"), 1);
  await call.advance(59_999);
  assert.deepEqual(call.hangups, []);
  await call.advance(1);
  assert.equal((await second).status, 410);
  assert.deepEqual(call.hangups, [115_000]);
});

test("a page that missed rotation can open the next observer while the old socket is still live", async t => {
  const call = observedCall(t);
  await call.start();
  const first = call.observe();
  await settle();
  await call.advance(40_000);
  await call.report();
  call.event("response.output_text.delta", { delta: "First turn" });
  await settle();
  await call.advance(32_000);
  assert.equal((await first).status, 204);
  assert.equal(call.event("input_audio_buffer.speech_started"), 1);
  const stop = new AbortController();
  const replacement = call.observe(stop.signal);
  await settle();
  assert.equal(call.event("session.updated"), 2);
  await call.advance(18_000);
  assert.equal(call.event("session.updated"), 1);
  assert.deepEqual(call.hangups, []);
  stop.abort();
  await replacement;
  await Promise.all(call.background);
});
