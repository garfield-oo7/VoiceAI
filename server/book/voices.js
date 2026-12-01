import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Designed character voices, shared by every book. Each one lives in its own file, data/voices/<hash>.json, keyed by
 * the normalized voice hint, so servers sharing data/ never rewrite one another's entries.
 * @typedef {{ key: string, voiceId: string, description: string, createdAt: string }} DesignedVoice
 */
export const VOICES_DIR = fileURLToPath(new URL("../../data/voices/", import.meta.url));

const ELEVENLABS = "https://api.elevenlabs.io";
const NAME_PREFIX = "Sidekick book ";
const KEEP_FREE = 5;
const DEFAULT_MAX = 8;
const DEADLINE_MS = 120_000;

/** Lookups and designs running in this process, by key, so two books never design the same voice twice. */
const pending = new Map();
/** Designs past the reservation point; counted against the registry cap and the account's free slots. */
let designing = 0;

export function voiceKey(hint) {
  return String(hint ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? "";
}

const hashOf = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const fileOf = (key) => path.join(VOICES_DIR, `${hashOf(key)}.json`);

async function readEntry(key) {
  try {
    return JSON.parse(await readFile(fileOf(key), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeEntry(entry) {
  await mkdir(VOICES_DIR, { recursive: true });
  const file = fileOf(entry.key);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(entry, null, 2));
  await rename(temp, file);
}

async function savedCount() {
  try {
    return (await readdir(VOICES_DIR)).filter((name) => name.endsWith(".json")).length;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

async function elevenLabs(method, pathname, body, env, timeout = 30_000) {
  const apiKey = env.ELEVENLABS_API_KEY?.trim();
  if (!apiKey) throw new Error("ELEVENLABS_API_KEY not set");
  const response = await fetch(`${ELEVENLABS}${pathname}`, {
    method,
    headers: { "xi-api-key": apiKey, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) {
    const error = new Error(`ElevenLabs ${pathname.split("?")[0]} HTTP ${response.status}`);
    error.status = response.status;
    try {
      const detail = (await response.json())?.detail;
      error.code = detail?.status ?? detail?.code;
      const message = detail?.message ?? (typeof detail === "string" ? detail : "");
      if (message) error.message += `: ${String(message).slice(0, 200)}`;
    } catch {}
    throw error;
  }
  return response.json();
}

/** A text-only description of an invented character. Never send reference audio: these voices are not clones. */
function describe(hint) {
  return `An original, fictional storybook character: ${String(hint).trim().slice(0, 300)}. ` +
    "Clear, expressive and friendly delivery for an audiobook read aloud, with natural pacing.";
}

async function stillExists(voiceId, env, run) {
  try {
    await run(() => elevenLabs("GET", `/v1/voices/${encodeURIComponent(voiceId)}`, null, env));
    return true;
  } catch (error) {
    if (error.status === 404 || error.code === "voice_not_found") return false;
    throw error;
  }
}

async function design(key, hint, max, env, run) {
  designing++;
  try {
    if (await savedCount() + designing > max) {
      console.log(`Designed voices: the registry is full (${max}); "${key}" keeps its premade voice.`);
      return null;
    }
    const plan = await run(() => elevenLabs("GET", "/v1/user/subscription", null, env));
    const freeSlots = plan.voice_limit - plan.voice_slots_used - designing;
    const freeEdits = plan.max_voice_add_edits == null ? Infinity : plan.max_voice_add_edits - plan.voice_add_edit_counter - designing;
    if (Math.min(freeSlots, freeEdits) < KEEP_FREE) {
      console.log(`Designed voices: too few free voice slots (${plan.voice_slots_used}/${plan.voice_limit} used, ` +
        `${plan.voice_add_edit_counter}/${plan.max_voice_add_edits} add/edits); "${key}" keeps its premade voice.`);
      return null;
    }
    const description = describe(hint);
    const { previews } = await run(() => elevenLabs("POST", "/v1/text-to-voice/design?output_format=mp3_22050_32", {
      voice_description: description,
      model_id: "eleven_ttv_v3",
      auto_generate_text: true,
    }, env, 90_000));
    const generatedVoiceId = previews?.[0]?.generated_voice_id;
    if (!generatedVoiceId) throw new Error("ElevenLabs voice design returned no preview");
    const { voice_id: voiceId } = await run(() => elevenLabs("POST", "/v1/text-to-voice", {
      voice_name: `${NAME_PREFIX}${hashOf(key).slice(0, 8)}`,
      voice_description: description,
      generated_voice_id: generatedVoiceId,
    }, env));
    try {
      await writeEntry({ key, voiceId, description, createdAt: new Date().toISOString() });
    } catch (error) {
      throw new Error(`saved voice ${voiceId} but could not record it: ${error.message}`, { cause: error });
    }
    console.log(`Designed voice ${voiceId} for "${key}".`);
    return voiceId;
  } finally {
    designing--;
  }
}

async function lookUp(key, hint, max, env, run) {
  const saved = await readEntry(key);
  if (saved) {
    if (await stillExists(saved.voiceId, env, run)) return saved.voiceId;
    await rm(fileOf(key), { force: true });
  }
  return design(key, hint, max, env, run);
}

function designedVoice(key, hint, max, env, run) {
  let task = pending.get(key);
  if (!task) {
    task = lookUp(key, hint, max, env, run).finally(() => pending.delete(key));
    pending.set(key, task);
  }
  return task;
}

/**
 * Give each character a voice designed from its voice hint, reusing a saved one with the same key. Never throws: on
 * a full registry, too few free slots, an error or the deadline, the character keeps the voice it already has.
 * `run(task)` runs one ElevenLabs request under the shared concurrency limit.
 */
export async function designVoices(cast, env, run) {
  const max = Number(env.BOOK_DESIGNED_VOICES_MAX?.trim() || DEFAULT_MAX);
  if (!(max > 0)) return cast;
  const keys = new Set();
  const characters = cast.filter((member) => {
    const key = voiceKey(member.voiceHint);
    if (member.role !== "character" || member.id === "narrator" || !key || keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  await Promise.all(characters.map(async (member) => {
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(resolve, DEADLINE_MS, null); });
    try {
      const voiceId = await Promise.race([designedVoice(voiceKey(member.voiceHint), member.voiceHint, max, env, run), deadline]);
      if (voiceId) member.voiceId = voiceId;
    } catch (error) {
      console.warn(`Designed voice for "${member.id}" failed; it keeps its premade voice.`, error.message);
    } finally {
      clearTimeout(timer);
    }
  }));
  return cast;
}
