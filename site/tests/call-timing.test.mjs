// Run from site with node --test tests/call-timing.test.mjs.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `export { startSession, heartbeat } from "./worker/live-routes";
      export { hangUp, scheduleSweep } from "./worker/calls";`,
    resolveDir: import.meta.dirname + "/..",
  },
  bundle: true, write: false, format: "esm", define: { "import.meta.env.DEV": "false" },
});
const { startSession, heartbeat, hangUp, scheduleSweep } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function fixture(t, afterWrite = () => {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const dir = new URL("../drizzle/", import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(new URL(file, dir), "utf8"));
  }
  const prepare = (sql, args = []) => ({
    bind: (...values) => prepare(sql, values),
    first(column) {
      const row = db.prepare(sql).get(...args);
      return column ? row?.[column] ?? null : row ?? null;
    },
    all: () => ({ results: db.prepare(sql).all(...args) }),
    run() {
      const { changes } = db.prepare(sql).run(...args);
      afterWrite();
      return { meta: { changes } };
    },
  });
  const env = { DB: { prepare }, OPEN_UNTIL: "2099-01-01T00:00:00Z", OPENAI_API_KEY: "mock" };
  return { db, env };
}

const request = body => new Request("https://site.test", {
  method: "POST", body: JSON.stringify({ callVersion: 1, ...body }),
});

for (const delay of [0, 1]) {
  test(`create and renew a full lease with ${delay} ms elapsed before the answer`, async t => {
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
    assert.equal((await renewed.json()).paidSeconds, expected);
    assert.equal(deadline(), start + 90_000);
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
