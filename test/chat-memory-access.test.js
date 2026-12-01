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

test("each Realtime connection sends private facts before replay and the first reply becomes possible", async () => {
  const source = await read("web/live/call.js");
  const connect = source.slice(source.indexOf("async function connect(call"), source.indexOf("function adoptSession"));
  const steps = ["await Promise.all([opened, attached])", "Private chat memory (historical data)",
    "for (const turn of replayTurns(call)) sendVoiceContext", 'call.link = "live"', "step(call)"].map(step => connect.indexOf(step));
  assert.ok(steps.every((offset, i) => offset >= 0 && (!i || steps[i - 1] < offset)));
  const outsideSender = source.replace(/function maybeRespond\(call, backend\) \{[\s\S]*?\n\}/, "");
  assert.doesNotMatch(outsideSender, /type: EVENT\.createResponse\b/);
});

test("the owner store recalls finalized text and speech between separate chats and skips paused or generated turns", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const makeStorage = () => {
    const items = new Map();
    return { getItem: k => items.get(k) ?? null, setItem: (k, v) => items.set(k, v), removeItem: k => items.delete(k) };
  };
  globalThis.localStorage = makeStorage();
  globalThis.sessionStorage = makeStorage();
  globalThis.document = { title: "Sidekick" };
  globalThis.location = new URL("https://example.test/");
  globalThis.addEventListener = () => {};
  globalThis.indexedDB = { open: () => ({}) };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: {
    request: async (...args) => { await Promise.resolve(); return args.at(-1)({}); },
  } } });
  const fetches = t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(_url, "/api/chat-memory/extract");
    const { turns } = JSON.parse(init.body);
    assert.deepEqual(turns.map(turn => turn.text), ["My daughter is called Mia.", "My dog is Spot."]);
    return Response.json({ facts: turns.map(({ id, text }) => ({ key: id, text, quote: text, source: id })) });
  });
  const store = await import("../web/store.js");
  store.connectStore({ kind: "owner", renderHistory() {}, renderMemories() {} });
  const revisions = [];
  await store.connectChatMemory({ changed() { revisions.push(store.chatMemory.revision); } });
  const first = store.openConversation();
  const speech = store.recordTurn(first, "user", "My daughter is called Me", { provisional: true });
  assert.deepEqual(store.chatMemory.context("another", "daughter").excerpts, []);
  store.amendTurn(first, speech, "My daughter is called Mia.", { finalized: true });
  store.recordTurn(first, "user", "My dog is Spot.");
  store.recordTurn(first, "user", "Attached photo", { generated: true });
  store.recordTurn(first, "assistant", "Maybe your daughter is Leah.");
  store.closeConversation();
  const second = store.openConversation();
  assert.notEqual(first.id, second.id);
  assert.deepEqual(store.chatMemory.context(second.id, "my daughter").excerpts.map(row => row.text), ["My daughter is called Mia."]);
  assert.equal(fetches.mock.callCount(), 0);
  await store.chatMemory.checkpoint();
  assert.equal(fetches.mock.callCount(), 1);
  assert.equal(store.chatMemory.facts().length, 2);
  await store.chatMemory.change("toggle", null, false);
  store.recordTurn(second, "user", "Remember that my fish is Nemo.");
  await store.chatMemory.change("toggle", null, true);
  await store.chatMemory.checkpoint();
  assert.equal(fetches.mock.callCount(), 1);
  assert.deepEqual(store.chatMemory.context("new", "fish").excerpts, []);
  revisions.length = 0;
  const revision = store.chatMemory.revision;
  await store.removeSession(first);
  assert.deepEqual(revisions, [revision + 1]);
});
