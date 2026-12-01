import { CONTENT_RULE, assetParts, structured } from "./openai.js";

const KINDS = ["story", "scrapbook"];
const AUDIENCES = ["child", "adult", "family"];
export const IMAGE_STYLES = ["Photo", "Watercolour", "Crayon", "Comic", "Pastel", "Vintage"];
const LOOK_MODEL = "gpt-6-luna";

const STRING = { type: "string" };
const NULLABLE_STRING = { type: ["string", "null"] };
const object = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

export const BRIEF_SCHEMA = object({
  kind: { type: "string", enum: KINDS },
  audience: { type: "string", enum: AUDIENCES },
  childName: NULLABLE_STRING,
  childAge: { type: ["integer", "null"] },
  people: { type: "array", items: object({ name: STRING, description: STRING }) },
  place: NULLABLE_STRING,
  dates: NULLABLE_STRING,
  tone: STRING,
  highlights: { type: "array", items: STRING },
  research: NULLABLE_STRING,
  language: STRING,
  imageStyle: { type: "string", enum: IMAGE_STYLES },
  illustrate: { type: "boolean" },
  story: NULLABLE_STRING,
});

const LOOK_SCHEMA = object({
  summary: STRING,
  draft: BRIEF_SCHEMA,
  unknowns: { type: "array", items: STRING, maxItems: 4 },
  questions: { type: "array", items: STRING, maxItems: 4 },
});

const LOOK_INSTRUCTIONS = [
  "You help Sidekick turn a user's photos, video key frames, video transcripts and story files into an interactive book.",
  "Look at everything and return:",
  "summary: one to three sentences on what the uploads show.",
  "draft: your best guess at the book brief. Use null, \"\" or [] for anything you cannot tell. Never invent names; describe people instead (\"a girl of about six\").",
  "kind is \"story\" for a story file or a children's tale, \"scrapbook\" for a trip, place or event. audience is who will read it.",
  "Use GPS coordinates, dates, signs and landmarks as evidence for the place and time.",
  "research is a topic worth looking up on the web for facts (a notable place, event, animal, building), or null.",
  "language is the language of the user's message or story, English by default. tone is one word or two, such as bedtime, adventure, funny, heartfelt or documentary.",
  "imageStyle is Photo for scrapbooks and Watercolour for children's stories unless the user says otherwise. illustrate is true for children's stories, otherwise false.",
  "story is the user's own story text when a story file was given (a short summary when it is long), else null.",
  "unknowns: at most four things Sidekick still needs to know that would change the book, most important first: who the people are, the place, who the book is for, the child's name, story or scrapbook, whether to look up facts. Leave out anything you can already tell.",
  "questions: one short, friendly spoken question per unknown, in the same order and in the user's language. When you have a guess, ask the user to confirm it, for example \"This looks like Lost River Gorge, right?\".",
  CONTENT_RULE,
].join(" ");

/** Quick look at a draft book's uploads: { summary, draft, unknowns, questions }. */
export async function look(job, dir, message, env) {
  const { parts } = await assetParts(job.assets, dir, { storyChars: 20_000 });
  const { value } = await structured({
    model: LOOK_MODEL, effort: "low", name: "book_look", schema: LOOK_SCHEMA,
    instructions: LOOK_INSTRUCTIONS, maxTokens: 6000, timeout: 90_000,
    content: [
      { type: "input_text", text: message ? `The user said: ${message}` : "The user has not said anything yet." },
      ...parts,
    ],
  }, env);
  const count = Math.min(value.unknowns.length, value.questions.length);
  return { ...value, unknowns: value.unknowns.slice(0, count), questions: value.questions.slice(0, count) };
}

function fail(field, rule) {
  throw Object.assign(new Error(`brief${field ? `.${field}` : ""} must be ${rule}`), { status: 400 });
}

const text = (max, { nullable = false } = {}) => (value, field) => {
  if (value === null && nullable) return null;
  if (typeof value !== "string" || value.length > max) fail(field, `text of at most ${max} characters${nullable ? " or null" : ""}`);
  return value.trim();
};
const oneOf = (values) => (value, field) => (values.includes(value) ? value : fail(field, `one of ${values.join(", ")}`));
const list = (max, item) => (value, field) => {
  if (!Array.isArray(value) || value.length > max) fail(field, `a list of at most ${max} items`);
  return value.map((entry, i) => item(entry, `${field}[${i}]`));
};
const person = (value, field) => {
  if (!value || typeof value !== "object") fail(field, "{ name, description }");
  return { name: text(80)(value.name, `${field}.name`), description: text(300)(value.description, `${field}.description`) };
};

const BRIEF_FIELDS = {
  kind: oneOf(KINDS),
  audience: oneOf(AUDIENCES),
  childName: text(60, { nullable: true }),
  childAge: (value, field) => (value === null || (Number.isInteger(value) && value >= 0 && value <= 17) ? value : fail(field, "a whole number from 0 to 17 or null")),
  people: list(12, person),
  place: text(200, { nullable: true }),
  dates: text(100, { nullable: true }),
  tone: text(60),
  highlights: list(12, text(300)),
  research: text(300, { nullable: true }),
  language: text(40),
  imageStyle: oneOf(IMAGE_STYLES),
  illustrate: (value, field) => (typeof value === "boolean" ? value : fail(field, "true or false")),
  story: text(20_000, { nullable: true }),
};

/** Parse an untrusted Brief; throws a 400 error naming the first bad field. */
export function parseBrief(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("", "an object");
  const brief = Object.fromEntries(Object.entries(BRIEF_FIELDS).map(([field, parse]) => [field, parse(value[field], field)]));
  for (const field of ["childName", "place", "dates", "research", "story"]) brief[field] ||= null;
  brief.language ||= "English";
  return brief;
}
