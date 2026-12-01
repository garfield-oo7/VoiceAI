// Only the Express owner opens this device store. Chat history owns the evidence.
export const MEMORY_KEY = "sidekick.chatMemory";
const MAX_FACTS = 16;
const MAX_BATCH = 12;
const clean = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
const normalize = text => text.normalize("NFKC").toLocaleLowerCase();
const stopWords = new Set("a an am and are at can did do does for from have how i in is it me my of on our that the to was we what whats you your".split(" "));

function words(text) {
  return (normalize(text).match(/[\p{L}\p{N}]+/gu) || [])
    .filter(word => word.length > 1 && !stopWords.has(word))
    .map(word => ["named", "called", "names"].includes(word) ? "name" : word);
}

function isEvidence(turn) {
  return turn.role === "user" && turn.memoryId && !turn.provisional && turn.text?.trim();
}

function evidence(chats, state) {
  return chats.filter(chat => !state.excluded.includes(chat.id)).flatMap(chat => chat.turns.filter(turn =>
    isEvidence(turn) && turn.at > state.cutoff
  ).map(turn => ({ id: turn.memoryId, chatId: chat.id, at: turn.at, text: turn.text })));
}

function firstEvidenceAt(chat) {
  let first;
  for (const turn of chat.turns) {
    if (!isEvidence(turn)) continue;
    const eligibleAt = turn.memoryEligibleAt ?? turn.at;
    first = Math.min(first ?? eligibleAt, eligibleAt);
  }
  return first;
}

function retainedFacts(state, chats) {
  const sources = new Set(chats.flatMap(chat => chat.turns.map(turn => turn.memoryId)));
  return state.facts.filter(fact => sources.has(fact.source) && !state.excluded.includes(fact.chatId));
}

export function rankExcerpts(rows, query, activeId) {
  const terms = new Set(words(clean(query, 500)));
  if (!terms.size) return [];
  const matches = [];
  for (const row of rows) {
    if (row.chatId === activeId) continue;
    const tokens = new Set(words(row.text));
    const hits = [...terms].filter(term => tokens.has(term));
    if (!hits.length) continue;
    const phrase = normalize(query.trim());
    const full = normalize(row.text);
    const score = hits.length + (full.includes(phrase) ? 1 : 0);
    const first = Math.max(0, full.indexOf(hits[0]) - 90);
    matches.push({ score, chatId: row.chatId, source: row.id, at: row.at, role: "user", text: row.text.slice(first, first + 320) });
  }
  return matches.sort((a, b) => b.score - a.score || b.at - a.at).slice(0, 3).map(({ score, ...match }) => match);
}

function mergeFacts(facts, changes, rows) {
  for (const change of changes) {
    const source = rows.find(row => row.id === change?.source);
    const key = clean(change?.key, 64).toLowerCase();
    const text = clean(change?.text, 160);
    const quote = clean(change?.quote, 240);
    if (!source || !key || !text || !quote || !source.text.includes(quote)) continue;
    const previous = facts.find(fact => fact.key === key || normalize(fact.text) === normalize(text));
    if (previous?.edited || previous?.at > source.at) continue;
    const entry = { id: previous?.id || crypto.randomUUID(), key, text, source: source.id, chatId: source.chatId, at: source.at };
    if (previous) facts.splice(facts.indexOf(previous), 1);
    facts.unshift(entry);
  }
  facts.sort((a, b) => Number(!!b.edited) - Number(!!a.edited) || b.at - a.at);
  facts.splice(MAX_FACTS);
}

/** A lock covers read/modify/write across tabs. Extraction holds a separate lock, so forgetting never waits for Luna. */
export async function openChatMemory({ storage, locks, history, extract, changed = () => {}, now = Date.now }) {
  const raw = () => JSON.parse(storage.getItem(MEMORY_KEY));
  const save = state => storage.setItem(MEMORY_KEY, JSON.stringify(state));
  const device = await locks.request(MEMORY_KEY, () => {
    const state = raw() ?? { device: crypto.randomUUID(), enabled: true, revision: 0, cutoff: 0, facts: [], done: [], excluded: [] };
    if (state.replayCutoff === undefined) {
      // Older stores recorded excluded IDs without the time an answer quoting them became private.
      state.replayCutoff = state.excluded.length ? now() : 0;
      save(state);
    }
    return state.device;
  });
  function read() {
    const state = raw();
    return state?.device === device ? state : null;
  }
  async function write(update) {
    return locks.request(MEMORY_KEY, () => {
      const state = read();
      if (!state || update(state) === false) return;
      save(state);
      changed();
    });
  }
  let job;
  async function checkpoint() {
    await locks.request(MEMORY_KEY + ".extract", { ifAvailable: true }, async lock => {
      if (!lock) return;
      for (;;) {
        const state = read();
        if (!state?.enabled) return;
        const chats = history();
        const done = new Set(state.done);
        const rows = evidence(chats, state).filter(row => !done.has(row.id)).sort((a, b) => a.at - b.at);
        if (!rows.length) return;
        const batch = rows.filter(row => row.chatId === rows[0].chatId).slice(0, MAX_BATCH)
          .map(row => ({ ...row, text: row.text.slice(0, 1600) }));
        job = new AbortController();
        let result;
        try {
          result = await extract(batch.map(({ id, text }) => ({ id, text })), retainedFacts(state, chats)
            .map(({ key, text }) => ({ key, text })), job.signal);
        } finally {
          job = null;
        }
        if (!Array.isArray(result)) return;
        await write(current => {
          if (!current.enabled || current.revision !== state.revision) return false;
          const fresh = history();
          const available = new Map(evidence(fresh, current).map(row => [row.id, row]));
          const valid = batch.filter(row => available.get(row.id)?.text.slice(0, 1600) === row.text);
          current.facts = retainedFacts(current, fresh);
          mergeFacts(current.facts, result, valid);
          current.done = [...new Set([...current.done.filter(id => available.has(id)), ...valid.map(row => row.id)])];
        });
      }
    });
  }
  return {
    get enabled() { return read()?.enabled === true; },
    get cutoff() { return read()?.cutoff || 0; },
    get revision() { return read()?.revision; },
    facts() { const state = read(); return state ? retainedFacts(state, history()) : []; },
    replay(turns, chatId) {
      const state = read();
      const exclusions = state?.sourceExclusions ?? {};
      let cutoff = Math.max(state?.cutoff || 0, state?.replayCutoff || 0, exclusions[chatId]?.at || 0);
      for (const turn of turns) {
        if (turn.role !== "assistant") continue;
        // Older answers have no provenance. They could quote a source only after it had an eligible turn.
        const matches = turn.memorySources
          ? turn.memorySources.map(id => exclusions[id]).filter(Boolean)
          : Object.values(exclusions).filter(source => source.firstEvidenceAt <= turn.at && turn.at <= source.at);
        for (const source of matches) cutoff = Math.max(cutoff, source.at, turn.at);
      }
      return cutoff ? turns.filter(turn => turn.at > cutoff) : turns;
    },
    trackReplay(turns, sources) {
      const answers = turns.filter(turn => turn.role === "assistant" && turn.memorySources?.length !== 0);
      if (!answers.length) return;
      const state = read();
      if (!state) return;
      const available = history().filter(chat => !state.excluded.includes(chat.id));
      for (const chat of available) {
        if (answers.some(turn => turn.memorySources
          ? turn.memorySources.includes(chat.id) : firstEvidenceAt(chat) <= turn.at)) sources.add(chat.id);
      }
    },
    resetSince(revision, chatId) {
      const state = read();
      if (!state) return revision !== undefined;
      const exclusions = state.sourceExclusions ?? {};
      if (exclusions[chatId]?.revision > revision) return true;
      // Storage events can arrive together. Each revision not accounted for by an exclusion is a global change.
      const scoped = Object.values(exclusions).filter(source => source.revision > revision);
      return scoped.length !== state.revision - revision;
    },
    sourceChats() {
      const state = read();
      return state ? history().filter(chat => !state.excluded.includes(chat.id) && chat.turns.some(turn => turn.memoryId)) : [];
    },
    lostSource(ids) {
      if (!ids?.size) return false;
      const state = read();
      const remaining = new Set(history().map(chat => chat.id));
      return [...ids].some(id => !state || state.excluded.includes(id) || !remaining.has(id));
    },
    context(activeId, query = "", sources) {
      const state = read();
      if (!state?.enabled) return;
      const chats = history();
      const facts = retainedFacts(state, chats);
      const excerpts = query ? rankExcerpts(evidence(chats, state), query, activeId) : [];
      if (sources) for (const row of [...facts, ...excerpts]) sources.add(row.chatId);
      return { facts: facts.map(({ text }) => text), excerpts };
    },
    checkpoint,
    abort() { job?.abort(); },
    async change(action, id, value) {
      job?.abort();
      await write(state => {
        if (action === "toggle") {
          state.enabled = value === true;
        } else if (action === "exclude" || action === "evict") {
          if (state.excluded.includes(id)) return false;
          state.excluded.push(id);
          state.facts = state.facts.filter(fact => fact.chatId !== id);
          if (action === "evict") return;
          const source = history().find(chat => chat.id === id);
          state.sourceExclusions ??= {};
          state.sourceExclusions[id] = { at: now(), revision: state.revision + 1, firstEvidenceAt: source && firstEvidenceAt(source) };
        } else {
          const fact = state.facts.find(entry => entry.id === id);
          if (action === "clear") state.facts = [];
          else if (!fact) return false;
          else if (action === "edit" && clean(value, 160)) Object.assign(fact, { text: clean(value, 160), edited: true });
          else if (action === "forget") state.facts = state.facts.filter(entry => entry.id !== id);
          else return false;
          // Repeated mentions and paraphrases in any older conversation must stay out of recall and extraction.
          state.cutoff = Math.max(state.cutoff, now());
          state.done = [];
        }
        state.revision++;
      });
    },
    async wipe() {
      job?.abort();
      await locks.request(MEMORY_KEY, () => { if (read()) storage.removeItem(MEMORY_KEY); });
    },
  };
}
