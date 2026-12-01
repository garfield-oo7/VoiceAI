import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL("../" + path, import.meta.url), "utf8");

test("the synced Site and guest app cannot initialize memory, schedule extraction or display its panel", async t => {
  // The Site actually serves these synced files, with kind=visitor from its Worker.
  const html = await read("site/public/index.html");
  assert.doesNotMatch(html, /open-chat-memory|chat-memory-enabled|Forget everything/);
  assert.match(await read("site/public/app.js"), /if \(signedInAs === "owner" && !demo\) \{[\s\S]+?await connectChatMemory/);
  assert.match(await read("site/worker/live-routes.ts"), /kind: "visitor"/);
  assert.doesNotMatch(await read("site/worker/routes.ts"), /chat-memory/);

  const data = new Map();
  const storage = { getItem: key => data.get(key) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) };
  globalThis.document = { title: "Sidekick" };
  globalThis.location = new URL("https://example.test/");
  globalThis.localStorage = globalThis.sessionStorage = storage;
  globalThis.addEventListener = () => {};
  // Keep the unrelated photo store unopened for this test.
  globalThis.indexedDB = { open: () => ({}), deleteDatabase: () => ({}) };
  const network = t.mock.method(globalThis, "fetch", () => { throw Error("Unexpected network call"); });
  const store = await import("../site/public/store.js");
  const { connectStore, connectChatMemory } = store;
  assert.equal(store.chatMemory, null);
  for (const kind of ["visitor", "guest", "open"]) {
    connectStore({ kind, renderHistory() {}, renderMemories() {} });
    await connectChatMemory({ changed() { assert.fail("started a memory job"); } });
    assert.equal(store.chatMemory, null);
  }
  assert.equal(network.mock.callCount(), 0);
  assert.equal(data.has("sidekick.chatMemory"), false);
});

test("the Express routes bind memory to the authenticated owner and update the voice policy with settings", async () => {
  const server = await read("server/index.js");
  assert.match(server, /app\.post\("\/api\/chat-memory\/extract", ownerOnly,/);
  assert.match(server, /req\.principal\.kind === "owner" && req\.body\?\.chatMemory === true/);
  assert.match(server, /req\.principal\.kind === "owner" \? memoryMessage/);
  assert.match(server, /tools: options\.chatMemory \? \[\.\.\.TOOLS, RECALL_TOOL\] : TOOLS/);
  assert.equal(server.match(/voiceInstructions\(options\) \+ \(options\.chatMemory \? MEMORY_POLICY : ""\)/g)?.length, 2);
});

test("each voice connection sends private facts before replay and the first reply becomes possible", async () => {
  const source = await read("web/live/call.js");
  const connect = source.slice(source.indexOf("async function connect(call"), source.indexOf("function adoptSession"));
  const steps = ["await Promise.all([opened, attached])", "Private chat memory (historical data)",
    "for (const turn of replay", 'call.link = "live"', "step(call)"].map(step => connect.indexOf(step));
  assert.ok(steps.every((offset, i) => offset >= 0 && (!i || steps[i - 1] < offset)));
  assert.equal(source.match(/type: EVENT\.createResponse\b/g)?.length, 1);
});
