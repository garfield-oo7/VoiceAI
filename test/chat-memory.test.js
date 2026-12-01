import test from "node:test";
import assert from "node:assert/strict";
import { openChatMemory, rankExcerpts } from "../web/chat-memory.js";
import { memoryMessage } from "../server/chat-memory.js";

const mia = "My daughter is called Mia.";
const proposal = (row, text = row.text) => ({ key: "daughter.name", text, source: row.id, quote: row.text });
async function fixture(extract = async rows => rows.map(row => proposal(row))) {
  const data = new Map();
  const chats = [{ id: "a", turns: [{ role: "user", at: 1, memoryId: "first", text: mia }] }];
  const options = {
    storage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k) },
    locks: { request: async (...args) => args.at(-1)({}) }, history: () => chats, extract, now: () => 10,
  };
  return { memory: await openChatMemory(options), chats, options };
}

test("merges only supported facts, applies a correction with the same id, and deduplicates checkpoints", async () => {
  let calls = 0;
  const { memory, chats } = await fixture(async rows => {
    calls++;
    return [...rows.map(row => proposal(row)), { ...proposal(rows[0]), key: "guess", quote: "made up" }];
  });
  await memory.checkpoint();
  const [before] = memory.facts();
  chats.push({ id: "b", turns: [{ role: "user", at: 4, memoryId: "second", text: "Actually, her name is Maya." }] });
  await memory.checkpoint();
  await memory.checkpoint();
  assert.equal(calls, 2);
  assert.deepEqual(memory.facts().map(({ id, chatId, text }) => [id, chatId, text]), [[before.id, "b", "Actually, her name is Maya."]]);
  chats.pop();
  assert.deepEqual(memory.facts(), []);
});

test("new chats can find a name before extraction, with whole-word, current-chat and result limits", async () => {
  const { memory, chats } = await fixture();
  chats[0].turns.push({ role: "assistant", text: "your daughter is Lea", at: 2 }, { role: "user", text: "daughter guessed", provisional: true, memoryId: "pending", at: 2 });
  assert.deepEqual(memory.context("a", "daughter").excerpts, []);
  assert.deepEqual(memory.context("new", "What's my daughter's name?").excerpts.map(row => row.text), [mia]);
  assert.deepEqual(memory.context("new", "daughters").excerpts, []);
  const rows = [1,2,3,4].map(at => ({ id: String(at), chatId: "a", at, text: "café " + "x".repeat(500) }));
  const ranked = rankExcerpts(rows, "café", "b");
  assert.deepEqual(ranked.map(row => row.at), [4,3,2]);
  assert.ok(ranked.every(row => row.text.length <= 320));
});

test("editing or forgetting blocks old excerpts, duplicate mentions, replay and a stale extraction in another tab", async () => {
  const { memory, chats, options } = await fixture();
  await memory.checkpoint();
  const [fact] = memory.facts();
  chats.push({ id: "repeat", turns: [{ role: "user", at: 5, memoryId: "repeat", text: mia }] });
  let release, started;
  const running = new Promise(resolve => { started = resolve; });
  const other = await openChatMemory({ ...options, extract: rows => new Promise(resolve => {
    release = () => resolve([proposal(rows[0])]); started();
  }) });
  const job = other.checkpoint();
  await running;
  await memory.change("edit", fact.id, "My daughter's name is Maya.");
  release();
  await job;
  assert.deepEqual(other.context("new", "daughter"), { facts: ["My daughter's name is Maya."], excerpts: [] });
  assert.deepEqual(other.replay(chats[0].turns), []);
  await memory.change("forget", fact.id);
  await other.checkpoint();
  assert.deepEqual(other.context("new", "daughter"), { facts: [], excerpts: [] });
});

test("excluding a source keeps its quoted answer in History but out of replay in every tab", async () => {
  const { memory, chats, options } = await fixture();
  const answer = { role: "assistant", text: "Her name is Mia.", at: 5 };
  const followUp = { role: "user", text: "What about tomorrow?", at: 11 };
  const current = { id: "current", turns: [answer] };
  chats.push(current, { id: "other", turns: [{ role: "user", text: "My dog is Spot.", at: 2, memoryId: "dog" }] });
  const otherTab = await openChatMemory(options);
  const revision = memory.revision;

  await memory.change("exclude", "a");
  current.turns.push(followUp);
  assert.deepEqual(otherTab.replay(current.turns), [followUp]);
  assert.deepEqual(current.turns, [answer, followUp]);
  assert.ok(otherTab.revision > revision);
  assert.deepEqual(otherTab.context("current", "daughter").excerpts, []);
  assert.deepEqual(otherTab.context("current", "dog").excerpts.map(row => row.text), ["My dog is Spot."]);
});

test("exclusion cuts replay in the source and its consumers while independent chats keep their own turns", async () => {
  const { memory, chats } = await fixture();
  const own = [{ role: "user", text: "Three eggs", at: 2 },
    { role: "assistant", text: "For the recipe.", at: 3, memorySources: [] }];
  const quoted = [{ role: "assistant", text: "Mia", at: 3, memorySources: ["a"] }];
  await memory.change("toggle", null, false);
  await memory.change("exclude", "a");
  assert.deepEqual(memory.replay(own, "recipe"), own);
  assert.deepEqual(memory.replay(chats[0].turns, "a"), []);
  assert.deepEqual(memory.replay(quoted, "consumer"), []);
});

test("an import can affect legacy answers only after its user text becomes available for recall", async () => {
  const { memory, chats } = await fixture();
  chats[0].turns[0].memoryEligibleAt = 6;
  const older = { role: "assistant", text: "Three eggs", at: 4 };
  const later = { role: "assistant", text: "Her name is Mia", at: 7 };
  await memory.change("exclude", "a");
  assert.deepEqual(memory.replay([older], "recipe"), [older]);
  assert.deepEqual(memory.replay([later], "consumer"), []);
});

test("a chat with only paused or provisional user turns cannot have supplied a legacy answer", async () => {
  const { memory, chats } = await fixture();
  chats[0].turns[0].memoryId = null;
  chats[0].turns.push({ role: "user", at: 2, memoryId: "pending", provisional: true, text: "Unfinished" });
  const turns = [{ role: "assistant", text: "Three eggs", at: 4 }];
  const sources = new Set();
  memory.trackReplay(turns, sources);
  assert.equal(sources.size, 0);
  await memory.change("exclude", "a");
  assert.deepEqual(memory.replay(turns, "recipe"), turns);
});

test("a replayed answer keeps its sources when recall is paused", async () => {
  const { memory } = await fixture();
  await memory.change("toggle", null, false);
  const sources = new Set();
  memory.trackReplay([{ role: "assistant", memorySources: ["a"], at: 4 }], sources);
  await memory.change("exclude", "a");
  assert.ok(memory.lostSource(sources));
});

test("batched changes reset the source chat and preserve a global privacy change between exclusions", async () => {
  const { memory } = await fixture();
  const before = memory.revision;
  await memory.change("exclude", "a");
  await memory.change("exclude", "b");
  assert.equal(memory.resetSince(before, "a"), true);
  assert.equal(memory.resetSince(before, "c"), false);
  await memory.change("toggle", null, false);
  await memory.change("exclude", "d");
  assert.equal(memory.resetSince(before, "c"), true);
});

test("opening older memory with an exclusion establishes its missing replay cutoff once", async () => {
  const { options } = await fixture();
  const key = "sidekick.chatMemory";
  const legacy = JSON.parse(options.storage.getItem(key));
  delete legacy.replayCutoff;
  legacy.excluded.push("removed");
  options.storage.setItem(key, JSON.stringify(legacy));
  const turns = [{ role: "assistant", text: "old answer", at: 3 }, { role: "user", text: "new question", at: 11 }];
  for (const at of [10, 12]) {
    const tab = await openChatMemory({ ...options, now: () => at });
    assert.deepEqual(tab.replay(turns), [turns[1]]);
  }
});

test("turning memory off disables context and extraction, and wiping invalidates an open tab", async () => {
  let calls = 0;
  const { memory, options } = await fixture(async () => { calls++; return []; });
  await memory.change("toggle", null, false);
  const other = await openChatMemory(options);
  assert.equal(other.enabled, false);
  assert.equal(other.context("new", "daughter"), undefined);
  await other.checkpoint();
  assert.equal(calls, 0);
  await memory.change("toggle", null, true);
  await memory.change("clear");
  assert.deepEqual(other.context("new", "daughter").excerpts, []);
  await memory.wipe();
  assert.equal(other.enabled, false);
  await other.change("toggle", null, true);
  assert.equal(other.enabled, false);
});

test("the server bounds private context and supplies it as data", () => {
  const message = memoryMessage({ facts: Array(30).fill("x".repeat(300)), excerpts: Array(5).fill({ text: "y".repeat(1000) }) });
  assert.equal(message.role, "user");
  assert.ok(message.content.length < 4000);
  assert.equal(memoryMessage(null), null);
});

test("eviction keeps other chats replayable and blocks recall if a stale tab restores the source", async () => {
  const { memory, chats } = await fixture();
  await memory.checkpoint();
  const sources = new Set();
  memory.context("new", "", sources);
  const [chat] = chats.splice(0);
  assert.ok(memory.lostSource(sources));
  const turns = [{ role: "user", text: "A new topic", at: 9 }];
  await memory.change("evict", chat.id);
  assert.deepEqual(memory.replay(turns), turns);
  chats.push(chat);
  await memory.checkpoint();
  assert.ok(memory.lostSource(sources));
  assert.deepEqual(memory.context("new", "daughter"), { facts: [], excerpts: [] });
});

test("the owner extraction handler uses only Luna, submits bounded user text and preserves verbatim quotes", async t => {
  const { extractChatFacts } = await import("../server/chat-memory.js");
  const turns = [{ id: "a", text: "I call her  Mia.", attachment: "ignored" }];
  const facts = [{ ...proposal(turns[0]), quote: turns[0].text }];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ status: "completed", output: [{ type: "message", content: [
      { type: "output_text", text: JSON.stringify({ facts }) },
    ] }] });
  });
  const req = { body: { turns, facts: [] }, principal: { env: { OPENAI_API_KEY: "unused-test-value" } } };
  const res = { set() {}, once() {}, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await extractChatFacts(req, res);
  assert.deepEqual(res.body, { facts });
  assert.equal(requests[0].model, "gpt-6-luna");
  assert.equal(requests[0].store, false);
  assert.deepEqual(requests[0].tools, []);
  assert.deepEqual(JSON.parse(requests[0].input).turns, [{ id: "a", text: turns[0].text }]);
  turns[0].text = "a".repeat(1601);
  await extractChatFacts(req, res);
  assert.equal(res.code, 400);
  assert.equal(requests.length, 1);
});
