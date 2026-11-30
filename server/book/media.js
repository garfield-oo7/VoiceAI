import { Buffer } from "node:buffer";
import { languageCode, narrateDialogue, narrateTimed } from "../../site/lib/create.mjs";
import { designVoices } from "./voices.js";

const ELEVENLABS = "https://api.elevenlabs.io";
const OPENAI = "https://api.openai.com/v1";
const DEFAULT_NARRATOR = "gOupLcAkjEnguROwi4oS";
const IMAGE_MODEL = "gpt-image-2.6-flare";
const MAX_REFERENCES = 16;
const RETRY_DELAYS_MS = [1500, 3000, 6000, 12000];
/** The Creator plan allows 5 concurrent ElevenLabs requests and answers 429 past that, so every book shares these slots. */
const ELEVENLABS_CONCURRENCY = 5;
export const elevenLabsSlot = limit(ELEVENLABS_CONCURRENCY);

const IMAGE_STYLES = {
  Photo: "a natural, photorealistic picture with soft daylight, like a real photograph",
  Watercolour: "a soft watercolour illustration on textured paper, gentle washes and loose edges",
  Crayon: "a child's crayon drawing with waxy strokes, bold simple shapes and bright colours",
  Comic: "bold comic-book art with clean ink outlines, flat bright colours and halftone shading",
  Pastel: "a soft pastel chalk illustration in gentle, muted colours",
  Vintage: "a vintage mid-century storybook illustration with muted print colours and light grain",
};

const HINT_WORDS = {
  gender: {
    female: ["girl", "woman", "female", "she", "her", "mother", "mum", "mom", "mummy", "mama", "grandma", "grandmother",
      "granny", "nana", "aunt", "auntie", "queen", "princess", "lady", "sister", "daughter", "witch", "madam"],
    male: ["boy", "man", "male", "he", "his", "father", "dad", "daddy", "papa", "grandpa", "grandfather", "grandad",
      "uncle", "king", "prince", "gentleman", "brother", "son", "wizard", "sir", "giant"],
    neutral: ["neutral", "robot", "androgynous", "nonbinary", "non-binary"],
  },
  age: {
    young: ["child", "kid", "little", "young", "small", "baby", "toddler", "teen", "teenage", "teenager", "boy", "girl",
      "puppy", "kitten", "cub", "tiny", "youthful", "sister", "brother", "son", "daughter", "princess", "prince"],
    middle_aged: ["adult", "mother", "father", "mum", "mom", "dad", "parent", "middle-aged", "teacher", "aunt", "uncle"],
    old: ["old", "elderly", "grandma", "grandpa", "grandmother", "grandfather", "granny", "nana", "grandad", "aged",
      "ancient", "wise", "elder"],
  },
  accent: {
    british: ["british", "uk", "london", "posh"],
    american: ["american", "usa"],
    australian: ["australian", "aussie"],
  },
};
const AGE_ORDER = ["young", "middle_aged", "old"];

let voicesPromise = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusOf(error) {
  return error.status ?? Number(/HTTP (\d{3})/.exec(error.message)?.[1]);
}

/** ElevenLabs answers 429 when the plan's concurrent request cap is hit; OpenAI does under bursts. Back off and retry.
 * Pass ElevenLabs work through elevenLabsSlot inside `task`, so a backoff never holds a slot. */
async function withRetry(task) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (statusOf(error) !== 429 || attempt >= RETRY_DELAYS_MS.length) throw error;
      await sleep(RETRY_DELAYS_MS[attempt] + Math.random() * 500);
    }
  }
}

async function failure(service, response) {
  const error = new Error(`${service} HTTP ${response.status}`);
  error.status = response.status;
  if (response.status === 401) {
    await response.body?.cancel();
    return error;
  }
  try {
    const body = await response.json();
    const detail = body?.error?.message ?? body?.detail?.message ?? (typeof body?.detail === "string" ? body.detail : "");
    error.code = body?.error?.code ?? body?.detail?.status ?? body?.detail?.code;
    if (detail) error.message += `: ${String(detail).slice(0, 200)}`;
  } catch {}
  return error;
}

function key(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} not set`);
  return value;
}

async function elevenLabsAudio(path, body, env, timeout) {
  const response = await fetch(`${ELEVENLABS}${path}?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key(env, "ELEVENLABS_API_KEY"), "Content-Type": "application/json", Accept: "audio/mpeg" },
    body: JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(timeout), ...(env.signal ? [env.signal] : [])]),
  });
  if (!response.ok) throw await failure("ElevenLabs", response);
  const audio = Buffer.from(await response.arrayBuffer());
  if (!audio.length) throw new Error("ElevenLabs returned no audio");
  return audio;
}

async function listVoices(env) {
  const voices = [];
  let pageToken = null;
  do {
    const url = new URL(`${ELEVENLABS}/v2/voices`);
    url.searchParams.set("page_size", "100");
    if (pageToken) url.searchParams.set("next_page_token", pageToken);
    const response = await fetch(url, {
      headers: { "xi-api-key": key(env, "ELEVENLABS_API_KEY") },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw await failure("ElevenLabs voices", response);
    const page = await response.json();
    voices.push(...page.voices);
    pageToken = page.has_more ? page.next_page_token : null;
  } while (pageToken && voices.length < 1000);
  return voices;
}

function voices(env) {
  voicesPromise ??= withRetry(() => elevenLabsSlot(() => listVoices(env))).catch((error) => {
    voicesPromise = null;
    throw error;
  });
  return voicesPromise;
}

/** A professional or cloned voice with no fine-tuned model fails TTS with `voice_not_fine_tuned`. */
function usable(voice) {
  return voice.category !== "professional" || Object.values(voice.fine_tuning?.state ?? {}).includes("fine_tuned");
}

function words(text) {
  return new Set(String(text ?? "").toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []);
}

function wanted(hint, table) {
  return Object.keys(table).filter((label) => table[label].some((word) => hint.has(word)));
}

/** Deterministic fit of one voice to a free-text voice hint such as "small brave girl, cheerful, British". */
function score(voice, hint, language) {
  const labels = voice.labels ?? {};
  const genders = wanted(hint, HINT_WORDS.gender);
  const ages = wanted(hint, HINT_WORDS.age);
  const accents = wanted(hint, HINT_WORDS.accent);
  let total = labels.use_case === "characters_animation" ? 1 : 0;

  if (genders.length) total += genders.includes(labels.gender) ? 4 : -4;
  if (ages.length) {
    const distance = Math.min(...ages.map((age) => Math.abs(AGE_ORDER.indexOf(age) - AGE_ORDER.indexOf(labels.age))));
    total += [3, 0, -2][distance] ?? -2;
  }
  if (accents.includes(labels.accent)) total += 2;

  const described = words([labels.descriptive, labels.use_case?.replace(/_/g, " "), voice.name.split(" - ")[1]].join(" "));
  for (const word of described) if (word.length > 2 && hint.has(word)) total += 2;

  const code = languageCode(language);
  if (code && code !== "en") {
    total += voice.verified_languages?.some((entry) => entry.language === code) ? 3 : -1;
  }
  return total;
}

export async function pickVoices(cast, { language }, env) {
  const all = await voices(env);
  const requested = env.ELEVENLABS_VOICE_ID?.trim();
  const listed = all.find((voice) => voice.voice_id === requested);
  const narratorVoice = requested && (!listed || usable(listed)) ? requested : DEFAULT_NARRATOR;
  const premade = all
    .filter((voice) => voice.category === "premade" && voice.voice_id !== narratorVoice)
    .sort((a, b) => a.voice_id.localeCompare(b.voice_id));
  const uses = new Map(premade.map((voice) => [voice.voice_id, 0]));

  for (const member of cast) {
    if (member.role === "narrator" || member.id === "narrator") {
      member.voiceId = narratorVoice;
      continue;
    }
    if (!premade.length) {
      member.voiceId = narratorVoice;
      continue;
    }
    const hint = words(`${member.voiceHint ?? ""} ${member.name ?? ""}`);
    const fewest = Math.min(...uses.values());
    let best = null;
    let bestScore = -Infinity;
    for (const voice of premade) {
      if (uses.get(voice.voice_id) !== fewest) continue;
      const fit = score(voice, hint, language);
      if (fit > bestScore) [best, bestScore] = [voice, fit];
    }
    uses.set(best.voice_id, fewest + 1);
    member.voiceId = best.voice_id;
  }
  return designVoices(cast, env, (task) => withRetry(() => elevenLabsSlot(task)));
}

/** Whether a guest may narrate with this voice: the default narrator or one of ElevenLabs' premade voices. */
export async function guestVoice(voiceId, env) {
  if (voiceId === undefined || voiceId === DEFAULT_NARRATOR) return true;
  return (await voices(env)).some((voice) => voice.voice_id === voiceId && voice.category === "premade");
}

function imageBytes(b64) {
  const image = Buffer.from(b64 ?? "", "base64");
  if (!image.length) throw new Error("OpenAI Images returned no image");
  return image;
}

/** Read an Images API event stream: `image_generation.*` or `image_edit.*` events, each a `data:` line of JSON.
 * Hands each `*.partial_image` to onPreview (awaited, so previews land in order and before the final) and returns the
 * `*.completed` image. A stream that errors or ends without a final image throws. */
async function streamedImage(response, onPreview) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
      const data = buffer.slice(0, end).split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("");
      buffer = buffer.slice(end + 2);
      if (!data || data === "[DONE]") continue;
      const event = JSON.parse(data);
      if (event.type?.endsWith(".partial_image")) await onPreview(imageBytes(event.b64_json), event.partial_image_index);
      else if (event.type?.endsWith(".completed")) return imageBytes(event.b64_json);
      else if (event.type === "error" || event.error) throw new Error(`OpenAI Images stream error: ${String(event.error?.message ?? event.message ?? "unknown").slice(0, 200)}`);
    }
  }
  throw new Error("OpenAI Images stream ended without an image");
}

/** Draw one picture and return it as JPEG. With `previews` (1–3) and `onPreview`, the request streams and onPreview
 * gets each rough preview the API sends before the final; a failed stream falls back to one plain request.
 * gpt-image-1.5 sends previews; the GPT Image 2.6 models sent none in testing (Nov 2026). */
export async function illustrate({ prompt, refImages = [], imageStyle, size = "1024x1536", quality = "medium", model = IMAGE_MODEL, previews = 0, onPreview }, env) {
  const style = IMAGE_STYLES[imageStyle];
  const text = [
    prompt,
    style ? `Art style: ${style}.` : "",
    refImages.length ? "Keep the people, animals and places in the reference images recognisable." : "",
    "Do not put any text, letters, words, numbers, captions, signs or watermarks in the image.",
  ].filter(Boolean).join("\n\n");
  const fields = { model, prompt: text, size, quality, n: 1, output_format: "jpeg" };

  const send = (extra) => withRetry(async () => {
    let body = JSON.stringify({ ...fields, ...extra });
    let headers = { Authorization: `Bearer ${key(env, "OPENAI_API_KEY")}`, "Content-Type": "application/json" };
    if (refImages.length) {
      body = new FormData();
      for (const [name, value] of Object.entries({ ...fields, ...extra })) body.append(name, String(value));
      refImages.slice(0, MAX_REFERENCES).forEach((image, index) => {
        const png = image[0] === 0x89 && image[1] === 0x50;
        body.append("image[]", new Blob([image], { type: png ? "image/png" : "image/jpeg" }), `ref-${index + 1}.${png ? "png" : "jpg"}`);
      });
      // Sent as bytes, not a streamed FormData: Node 26's fetch crashes the process (ERR_INVALID_STATE, uncaught)
      // when a FormData request starts on a signal that is already aborted, as a stopped guest job's is.
      const packed = new Response(body);
      headers = { Authorization: headers.Authorization, "Content-Type": packed.headers.get("Content-Type") };
      body = Buffer.from(await packed.arrayBuffer());
    }
    const response = await fetch(`${OPENAI}/images/${refImages.length ? "edits" : "generations"}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.any([AbortSignal.timeout(150_000), ...(env.signal ? [env.signal] : [])]),
    });
    if (!response.ok) throw await failure("OpenAI Images", response);
    return response;
  });

  if (previews > 0 && onPreview) {
    try {
      return await streamedImage(await send({ stream: true, partial_images: previews }), onPreview);
    } catch (error) {
      console.error("OpenAI Images stream failed; drawing again without previews.", error.message);
    }
  }
  const json = await (await send({})).json();
  return imageBytes(json.data?.[0]?.b64_json);
}

/** Merge back-to-back segments from the same speaker into one span. */
function speakerSpans(segments, lines) {
  const spans = [];
  for (const segment of segments) {
    const speakerId = lines[segment.dialogue_input_index]?.speakerId ?? "narrator";
    const last = spans.at(-1);
    if (last?.speakerId === speakerId) last.end = Math.max(last.end, segment.end_time_seconds);
    else spans.push({ speakerId, start: segment.start_time_seconds, end: segment.end_time_seconds });
  }
  return spans;
}

export async function narratePage({ page, cast, language, previousText, nextText }, env) {
  const voiceOf = new Map(cast.map((member) => [member.id, member.voiceId]));
  const narratorVoice = voiceOf.get("narrator") || env.ELEVENLABS_VOICE_ID?.trim() || DEFAULT_NARRATOR;
  const lines = (page.lines ?? [])
    .filter((line) => line.text?.trim())
    .map((line) => {
      const speakerId = voiceOf.has(line.speakerId) ? line.speakerId : "narrator";
      return { speakerId, text: line.text, voiceId: voiceOf.get(speakerId) || narratorVoice };
    });
  const text = page.text?.trim() ? page.text : lines.map((line) => line.text).join(" ");
  if (!text.trim()) throw new Error(`Page ${page.id} has no text to narrate`);

  const speakerIds = new Set(lines.map((line) => line.speakerId));
  try {
    if (speakerIds.size <= 1) {
      const speakerId = lines[0]?.speakerId ?? "narrator";
      const { audio, alignment } = await withRetry(() => elevenLabsSlot(() => narrateTimed({
        text,
        voiceId: lines[0]?.voiceId ?? narratorVoice,
        languageCode: language,
        previousText: previousText?.slice(-300),
        nextText: nextText?.slice(0, 300),
      }, env)));
      const end = alignment.character_end_times_seconds.at(-1) ?? 0;
      return { audio, alignment, speakers: [{ speakerId, start: 0, end }] };
    }
    const { audio, alignment, voiceSegments } = await withRetry(() => elevenLabsSlot(() => narrateDialogue({
      lines: lines.map(({ text: lineText, voiceId }) => ({ text: lineText, voiceId })),
      languageCode: language,
    }, env)));
    return { audio, alignment, speakers: speakerSpans(voiceSegments, lines) };
  } catch (error) {
    throw new Error(`ElevenLabs narration for page ${page.id} failed: ${error.message}`, { cause: error });
  }
}

export async function ambience({ prompt, seconds = 18 }, env) {
  return withRetry(() => elevenLabsSlot(() => elevenLabsAudio("/v1/sound-generation", {
    text: prompt,
    model_id: "eleven_text_to_sound_v3",
    loop: true,
    duration_seconds: Math.min(30, Math.max(0.5, seconds)),
    prompt_influence: 0.4,
  }, env, 90_000)));
}

export async function music({ prompt, seconds = 75 }, env) {
  try {
    return await withRetry(() => elevenLabsSlot(() => elevenLabsAudio("/v1/music", {
      prompt,
      model_id: "music_v2_5",
      music_length_ms: Math.round(Math.min(600, Math.max(3, seconds)) * 1000),
      force_instrumental: true,
    }, env, 240_000)));
  } catch (error) {
    if (error.status === 402 || error.status === 403) {
      throw new Error(`music needs a paid ElevenLabs plan (HTTP ${error.status})`, { cause: error });
    }
    throw error;
  }
}

export function limit(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { task, resolve, reject } = queue.shift();
    Promise.resolve().then(task).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (task) => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    next();
  });
}
