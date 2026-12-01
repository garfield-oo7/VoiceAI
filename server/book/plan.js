import { CONTENT_RULE, assetParts, structured } from "./openai.js";

const PLAN_MODEL = "gpt-6.1-terra";
const LAYOUTS = ["cover", "photo", "scrapbook", "illustration", "timeline", "sources"];
const PAGES = { min: 3, max: 16 };
const TARGET_PAGES = { min: 6, max: 12 };
const PICTURE_LAYOUTS = new Set(["photo", "scrapbook"]);

/** Without illustrations a book can only be as long as its photos allow, so the target shrinks to fit them. */
function pageTarget(brief, photoCount) {
  return brief.illustrate ? TARGET_PAGES : { min: Math.max(PAGES.min, Math.min(TARGET_PAGES.min, photoCount)), max: TARGET_PAGES.max };
}
const YEAR = /\b(1[0-9]{3}|20[0-9]{2})\b/;
/** A quoted span in any of the quote styles the planner writes. */
const QUOTED = /[“"«「『][^”"»」』]*[”"»」』]/gu;
const LETTER = /\p{L}/u;
const MAX_AMBIENCES = 3;
const NARRATION_CHARS = 1800;
const MAX_CHARACTERS = 6;

const STRING = { type: "string" };
const object = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });
const idFrom = (values) => (values.length ? { type: "string", enum: values } : STRING);
const listOf = (items, values, maxItems) => ({ type: "array", items, ...(values.length ? (maxItems ? { maxItems } : {}) : { maxItems: 0 }) });

/** The planner's schema. Ids of photos and sources are enums, so the model can only cite real ones. Server-owned fields are left out. */
function planSchema(imageIds, sourceIds) {
  const page = object({
    layout: { type: "string", enum: LAYOUTS },
    heading: { type: ["string", "null"] },
    text: STRING,
    lines: { type: "array", items: object({ speakerId: STRING, text: STRING }) },
    photos: listOf(object({ assetId: idFrom(imageIds), caption: STRING }), imageIds),
    illustration: nullable(object({ prompt: STRING, refAssetIds: listOf(idFrom(imageIds), imageIds, 3) })),
    facts: { type: "array", items: object({ text: STRING, sourceIds: listOf(idFrom(sourceIds), sourceIds) }) },
    timeline: { type: "array", items: object({ label: STRING, text: STRING }) },
    quiz: nullable(object({ question: STRING, options: { type: "array", items: STRING }, answer: { type: "integer" } })),
    ambience: nullable(object({ prompt: STRING })),
  });
  return object({
    title: STRING,
    cast: { type: "array", items: object({ id: STRING, name: STRING, role: { type: "string", enum: ["narrator", "character"] }, voiceHint: STRING }) },
    characters: { type: "array", items: object({ name: STRING, look: STRING, refAssetIds: listOf(idFrom(imageIds), imageIds, 3) }) },
    pages: { type: "array", items: page },
    music: nullable(object({ prompt: STRING })),
  });
}

const SHARED_RULES = [
  "You plan an interactive flip book for Sidekick from the user's photos, video frames, video transcripts, story and brief. Return the book as JSON.",
  "Write everything the reader sees or hears in the brief's language. Keep the title short.",
  "The cover shows the title by itself, so the cover's heading is null and its text is a one-line intro, never the title again.",
  "cast[0] is the narrator: id \"narrator\", role \"narrator\", and a voiceHint that suits the tone and audience, such as \"warm, gentle grandmother\" or \"calm documentary narrator\".",
  "Add a character to cast only if it speaks lines in the book: a short lowercase id, role \"character\", and a voiceHint such as \"cheerful six-year-old girl\".",
  "lines is the page's narration in reading order and the only thing read aloud, so every word the page says belongs in lines: narration as narrator lines, and each spoken part as a line for its speaker. On a page with dialogue, a character's line holds only the spoken words, inside their quotation marks; the speech tag and everything around it (\"said Mia\", \"Pip whispered\", what happens next) are narrator lines between them. text is the lines joined with spaces, word for word; the app rebuilds it from lines.",
  "photos places the user's photos and video frames by asset id, each with a short caption. Video frames are photos too: use a frame whenever it shows a moment, view or person the photos do not. Use every good photo and frame once, never twice; skip only blurry or near-duplicate frames.",
  "Every photo and scrapbook page shows at least one photo. Never make a photo page without a photo.",
  "Keep narration short: about 15 to 50 words a page for young children, at most about 120 for adults.",
  "ambience is a short sound-effect prompt for the page's setting, such as \"gentle rainforest birds and a distant stream\", or null. Use at most three distinct ambience prompts in the book and repeat the exact same prompt on pages that share a setting.",
  "music is one instrumental background track prompt that fits the tone, or null.",
  "When illustrate is true, illustration.prompt is a self-contained image prompt: the scene, the action, the framing, and the look of every person in it, taken from the photos and the brief, so they look the same on every page. Ask for no text or lettering in the image. refAssetIds lists up to three photo ids that clearly show the people in that scene. When illustrate is false, every illustration is null.",
  `When illustrate is true, characters lists the main people and animals who appear in the illustrations, whether or not they speak, at most ${MAX_CHARACTERS}. Each has the name the story uses for them, a look of one or two sentences that every picture keeps (age, build, skin, hair, one outfit with its colours, one distinctive detail), taken from the photos and the brief, and refAssetIds with up to three photo ids that clearly show that character, or [] when no photo does. A character sheet is drawn from this list and passed to every illustration, so call characters by these names in illustration prompts. When illustrate is false, characters is [].`,
  "Never invent names for real people. Use the brief's names, or roles such as Grandpa.",
  "Source ids belong only in sourceIds. Never write them, or words like \"source\", in text, lines, headings or captions.",
  "quiz is null unless a rule below asks for one. facts and timeline are [] unless a rule below asks for them; fact cards appear only on scrapbook pages.",
  CONTENT_RULE,
];

const KIND_RULES = {
  scrapbook: [
    "This is a scrapbook. Page 1 has layout \"cover\" with the title, a one-line intro and the best photo.",
    "Then at least two scrapbook pages (layout \"scrapbook\"), with the photos spread across them: one to three photos with captions around one to three fact cards. Each fact card is one short, interesting fact from the research notes with the sourceIds that back it; never state a researched fact without its source id. Do not make fact cards that only describe the photos.",
    "If the research notes mention dates or years, add one timeline page (layout \"timeline\") with three to six entries in date order, each with a short label such as the year.",
    "If there are sources, end with a page of layout \"sources\" whose text is one short line; the app lists the sources itself.",
  ],
  story: [
    "This is a story. Page 1 has layout \"cover\". Then tell the story across photo pages (layout \"photo\") and illustration pages (layout \"illustration\") for moments no photo shows. When illustrate is false, an illustration page is a text-only page with illustration null. Follow the user's story when one is given, and keep every part of it even where no photo shows it.",
    "When characters talk, give them spoken lines, with the narrator's lines between them.",
    "For a child, use simple, warm words, one to three short sentences a page, and the child's name. Only when the audience is child, you may put one quiz on the last page: a question about the story with three options and the index of the right one.",
  ],
};

/** A character's line keeps only its quoted words; speech tags around them ("said Mia") go to the narrator. */
function splitSpeechTags(lines) {
  const split = lines.flatMap((line) => {
    const quotes = line.speakerId === "narrator" ? [] : [...line.text.matchAll(QUOTED)];
    if (!quotes.length) return [line];
    const parts = [];
    let at = 0;
    for (const { 0: quote, index } of quotes) {
      parts.push({ speakerId: "narrator", text: line.text.slice(at, index).trim() }, { speakerId: line.speakerId, text: quote });
      at = index + quote.length;
    }
    parts.push({ speakerId: "narrator", text: line.text.slice(at).trim() });
    return parts.filter(({ speakerId, text }) => (speakerId === "narrator" ? LETTER.test(text) : text));
  });
  return split.reduce((merged, line) => {
    const last = merged.at(-1);
    if (last?.speakerId === line.speakerId) last.text = `${last.text} ${line.text}`;
    else merged.push({ ...line });
    return merged;
  }, []);
}

const bare = (text) => text?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") ?? "";

/** Deterministic repairs. lines is the narration, so text is rebuilt from it: what the page shows is what is read aloud. */
function normalize(plan, brief, sources) {
  // The planner should list the brief's people itself; if it listed no one, they still get a character sheet.
  const characters = !brief.illustrate ? []
    : plan.characters.length ? plan.characters
      : (brief.people ?? []).map(({ name, description }) => ({ name, look: description, refAssetIds: [] }));
  plan.characters = characters.filter(({ name, look }) => name?.trim() && look?.trim()).slice(0, MAX_CHARACTERS);
  const ambiences = [];
  for (const page of plan.pages) {
    if (!brief.illustrate) page.illustration = null;
    if (page.layout === "photo" && !page.photos.length && page.illustration) page.layout = "illustration";
    if (brief.audience !== "child") page.quiz = null;
    if (page.layout !== "scrapbook") page.facts = [];
    const prompt = page.ambience?.prompt.trim();
    if (prompt && !ambiences.includes(prompt) && ambiences.length < MAX_AMBIENCES) ambiences.push(prompt);
    page.ambience = prompt && ambiences.includes(prompt) ? { prompt } : null;
    if (page.layout === "cover" && bare(page.heading) === bare(plan.title)) page.heading = null;
    const lines = splitSpeechTags(page.lines.map((line) => ({ ...line, text: line.text.trim() })).filter((line) => line.text));
    page.lines = lines.length ? lines : page.text.trim() ? [{ speakerId: "narrator", text: page.text.trim() }] : [];
    page.text = page.lines.map((line) => line.text).join(" ");
  }
  if (sources.length && !plan.pages.some((page) => page.layout === "sources")) {
    plan.pages.push({
      layout: "sources", heading: null, text: "", lines: [], photos: [], illustration: null,
      facts: [], timeline: [], quiz: null, ambience: null,
    });
  }
  return plan;
}

/** What a good book has that a usable one may lack. Worth one corrective retry, never a failure. */
function planGaps(plan, job, imageIds) {
  const gaps = [];
  const count = plan.pages.length;
  const target = pageTarget(job.brief, imageIds.length);
  if (count < target.min || count > target.max) gaps.push(`The book has ${count} pages; make ${target.min} to ${target.max}.`);
  const placed = new Set(plan.pages.flatMap((page) => page.photos.map(({ assetId }) => assetId)));
  const unused = job.assets.filter(({ type, id }) => type === "photo" && imageIds.includes(id) && !placed.has(id)).map(({ id }) => id);
  if (unused.length) gaps.push(`Photos ${unused.join(", ")} are not on any page; place each one unless it is blurry or a near-duplicate.`);
  const empty = plan.pages.flatMap((page, i) => PICTURE_LAYOUTS.has(page.layout) && !page.photos.length ? [i + 1] : []);
  if (empty.length) gaps.push(`Pages ${empty.join(", ")} show no photo; give each a photo or merge it into a neighbouring page.`);
  if (job.brief.kind === "scrapbook") {
    const layouts = plan.pages.map(({ layout }) => layout);
    if (layouts.filter((layout) => layout === "scrapbook").length < 2) gaps.push("Make at least two scrapbook pages.");
    const notes = job.research?.notes.map(({ answer }) => answer).join(" ") ?? "";
    if (YEAR.test(notes) && !layouts.includes("timeline")) gaps.push("The research has dates; add a timeline page.");
    if (job.research?.sources.length && plan.pages.some((page) => page.facts.some(({ sourceIds }) => !sourceIds.length))) {
      gaps.push("Every fact card needs the sourceIds that back it.");
    }
  }
  return gaps;
}

/** Problems a schema cannot catch. An empty list means the plan is usable. */
export function validatePlan(plan) {
  const errors = [];
  const castIds = plan.cast.map(({ id }) => id);
  if (plan.pages.length < PAGES.min || plan.pages.length > PAGES.max) errors.push(`The book has ${plan.pages.length} pages; use ${PAGES.min} to ${PAGES.max}.`);
  if (plan.pages[0]?.layout !== "cover") errors.push("Page 1 must have layout \"cover\".");
  if (plan.cast[0]?.id !== "narrator" || plan.cast[0]?.role !== "narrator") errors.push("cast[0] must be the narrator with id \"narrator\".");
  if (plan.cast.slice(1).some(({ role }) => role !== "character")) errors.push("Only cast[0] may have role \"narrator\".");
  if (new Set(castIds).size !== castIds.length) errors.push("Cast ids must be unique.");
  const placed = new Set();
  for (const [i, page] of plan.pages.entries()) {
    const where = `Page ${i + 1}`;
    for (const { speakerId } of page.lines) {
      if (!castIds.includes(speakerId)) errors.push(`${where} has a line for "${speakerId}", who is not in cast.`);
    }
    const spoken = page.lines.reduce((total, line) => total + line.text.length, 0);
    if (spoken > NARRATION_CHARS) errors.push(`${where} has ${spoken} characters of narration; keep it under ${NARRATION_CHARS}.`);
    for (const { assetId } of page.photos) {
      if (placed.has(assetId)) errors.push(`${where} reuses photo ${assetId}; use each photo at most once.`);
      placed.add(assetId);
    }
    if (page.quiz && (page.quiz.options.length < 2 || page.quiz.options.length > 4 || page.quiz.answer < 0 || page.quiz.answer >= page.quiz.options.length)) {
      errors.push(`${where} has a quiz that needs two to four options and an answer index within them.`);
    }
  }
  return errors;
}

/** The contract's Book: the plan plus server-owned ids and empty media slots. */
function toBook(plan, job) {
  return {
    schemaVersion: 1,
    id: job.id,
    kind: job.brief.kind,
    title: plan.title,
    language: job.brief.language,
    cast: plan.cast.map((member) => ({ ...member, voiceId: null })),
    characters: plan.characters,
    characterSheet: null,
    pages: plan.pages.map((page, i) => ({
      id: `p${i + 1}`,
      ...page,
      illustration: page.illustration && { ...page.illustration, url: null },
      ambience: page.ambience && { ...page.ambience, url: null },
      audio: null,
    })),
    sources: job.research?.sources ?? [],
    music: plan.music && { prompt: plan.music.prompt, url: null },
  };
}

function researchText(research) {
  if (!research) return "No web research.";
  const notes = research.notes.map(({ answer, sourceIds }) => `${answer} [sources: ${sourceIds.join(", ") || "none"}]`);
  const sources = research.sources.map(({ id, title, url }) => `${id}: ${title} (${url})`);
  return `Research notes:\n${notes.join("\n\n")}\n\nSources:\n${sources.join("\n")}`;
}

/** Plan the book for a job with a brief: returns the contract's Book, after one corrective retry if the first plan is invalid. */
export async function planBook(job, dir, env) {
  const { parts, imageIds } = await assetParts(job.assets, dir, { storyChars: 60_000 });
  const schema = planSchema(imageIds, (job.research?.sources ?? []).map(({ id }) => id));
  const content = [
    { type: "input_text", text: `Brief:\n${JSON.stringify(job.brief, null, 1)}` },
    { type: "input_text", text: researchText(job.research) },
    ...parts,
  ];
  const target = pageTarget(job.brief, imageIds.length);
  const instructions = [...SHARED_RULES, `Make ${target.min} to ${target.max} pages including the cover.`, ...KIND_RULES[job.brief.kind]].join(" ");
  let errors = [];
  let usable = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const { value } = await structured({
      model: PLAN_MODEL, effort: "medium", name: "book_plan", schema, instructions,
      maxTokens: 24_000, timeout: 300_000, content,
    }, env);
    const plan = normalize(value, job.brief, job.research?.sources ?? []);
    errors = validatePlan(plan);
    const gaps = attempt === 1 ? planGaps(plan, job, imageIds) : [];
    if (!errors.length && !gaps.length) return toBook(plan, job);
    if (!errors.length) usable = plan;
    const problems = [...errors, ...gaps];
    console.error(`Book ${job.id} plan attempt ${attempt} needs another pass.`, problems.join(" "));
    content.push({
      type: "input_text",
      text: `Your previous book had these problems:\n- ${problems.join("\n- ")}\n\nPrevious book:\n${JSON.stringify(value)}\n\nReturn the whole corrected book.`,
    });
  }
  if (usable) return toBook(usable, job);
  throw new Error(`The planned book was invalid: ${errors.join(" ")}`);
}
