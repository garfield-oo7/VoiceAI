// Sidekick's open week on the Site: the owner's OpenAI key pays, so every route that spends it needs a signed-in
// ChatGPT visitor, an open week, and room under today's limits. Change the limits here; nowhere else holds them.
//
// OPEN_UNTIL (a Site setting, not code) is when the week ends, as an ISO date-time such as 2026-12-09T00:00:00+08:00.
// Unset or unreadable counts as ended, so a missing setting never spends.

export const LIMITS = {
  /** Each ChatGPT user, per Singapore day. */
  perPerson: { voiceSeconds: 20 * 60, chats: 40, lookups: 40, sessions: 60 },
  /** Everyone together, per Singapore day. */
  everyone: { voiceSeconds: 120 * 60, chats: 1500, lookups: 1500, sessions: 3000 },
  /** A live call reports in this often; each report pays for the time up to the next one. */
  heartbeatSeconds: 30,
  /** After OpenAI answers that the project's spend limit is reached, the Site waits this long before asking it again. */
  pauseMinutes: 10,
};

export type Allowance = keyof typeof LIMITS.perPerson;
export type WeekState = "open" | "ended" | "paused";

export const SIGN_IN = "/signin-with-chatgpt?return_to=%2F";
export const SIGN_OUT = "/signout-with-chatgpt?return_to=%2F";
const USER_HEADER = "oai-authenticated-user-id";
const EVERYONE = "*";
const SINGAPORE_OFFSET_MS = 8 * 60 * 60 * 1000;

export const NOTICE = {
  ended: "Sidekick's open week has ended. Thanks for trying it.",
  paused: "Sidekick's open week is paused. Please try again later.",
  signIn: "Sign in with ChatGPT to use Sidekick.",
  everyone: "Sidekick has reached today's limit for everyone. Please try again tomorrow.",
  voiceSeconds: "You've used today's voice time. Typed chat still works, and voice is back tomorrow.",
  sessions: "You've started a lot of voice calls today. Voice is back tomorrow.",
  chats: "You've reached today's limit for typed chat. It's back tomorrow.",
  lookups: "You've reached today's limit for web lookups. They're back tomorrow.",
};

/** A refusal the page shows as is and never retries. */
export function refusal(reason: keyof typeof NOTICE) {
  const status = reason === "signIn" ? 401 : reason === "ended" ? 403 : reason === "paused" ? 503 : 429;
  const code = reason === "signIn" ? "signin_required" : reason;
  return Response.json(
    { error: NOTICE[reason], code, final: true, ...(reason === "signIn" && { signIn: SIGN_IN }) },
    { status, headers: { "Cache-Control": "no-store" } },
  );
}

export function visitor(request: Request) {
  return request.headers.get(USER_HEADER) || null;
}

function database(env: Cloudflare.Env) {
  if (!env.DB) throw new Error("The D1 binding DB is missing");
  return env.DB;
}

function singaporeDay(now = Date.now()) {
  return new Date(now + SINGAPORE_OFFSET_MS).toISOString().slice(0, 10);
}

export async function weekState(env: Cloudflare.Env, now = Date.now()): Promise<WeekState> {
  if (!(now < Date.parse(env.OPEN_UNTIL ?? ""))) return "ended";
  const pausedAt = await database(env).prepare("SELECT value FROM site_state WHERE key = 'paused_at'").first<string>("value");
  return pausedAt && now - Date.parse(pausedAt) < LIMITS.pauseMinutes * 60_000 ? "paused" : "open";
}

/** OpenAI said the project's spend limit is reached: every spending route answers "paused" for a while. */
export async function pause(env: Cloudflare.Env) {
  await database(env).prepare("INSERT OR REPLACE INTO site_state (key, value) VALUES ('paused_at', ?)")
    .bind(new Date().toISOString()).run();
}

export function spendLimitReached(status: number, code: unknown) {
  return status === 429 && code === "project_spend_limit_exceeded";
}

/**
 * Take `want` of `allowance` from today's limits for `user` and for everyone, before the OpenAI call that spends it.
 * With `partial`, as much as is left (at most `want`) is taken. Resolves the amount taken, or the refusal to send.
 */
async function left(db: D1Database, day: string, user: string, allowance: Allowance) {
  const { results } = await db.prepare("SELECT who, used FROM usage WHERE day = ? AND kind = ? AND who IN (?, ?)")
    .bind(day, allowance, user, EVERYONE).all<{ who: string; used: number }>();
  const used = (who: string) => results.find((row) => row.who === who)?.used ?? 0;
  return { mine: LIMITS.perPerson[allowance] - used(user), everyone: LIMITS.everyone[allowance] - used(EVERYONE) };
}

/** The refusal when `user` has less than `want` of `allowance` left today, alone or with everyone; null otherwise. */
export async function lacks(env: Cloudflare.Env, user: string, allowance: Allowance, want = 1) {
  const { mine, everyone } = await left(database(env), singaporeDay(), user, allowance);
  return Math.min(mine, everyone) < want ? refusal(everyone < want && everyone <= mine ? "everyone" : allowance) : null;
}

/**
 * Take `want` of `allowance` from today's limits for `user` and for everyone, before the OpenAI call that spends it.
 * With `partial`, as much as is left (at most `want`) is taken. Resolves the amount taken, or the refusal to send.
 */
export async function reserve(env: Cloudflare.Env, user: string, allowance: Allowance, want: number, { partial = false } = {}) {
  const db = database(env);
  const day = singaporeDay();
  const { mine, everyone } = await left(db, day, user, allowance);
  const amount = Math.min(want, mine, everyone);
  if (amount <= 0 || (!partial && amount < want)) return refusal(everyone < want && everyone <= mine ? "everyone" : allowance);

  // Each row grows only while it stays under its cap, so requests racing past the check above cannot overspend.
  const take = (who: string, cap: number) => db.prepare(
    "INSERT INTO usage (day, who, kind, used) VALUES (?1, ?2, ?3, ?4) " +
    "ON CONFLICT (day, who, kind) DO UPDATE SET used = usage.used + excluded.used WHERE usage.used + excluded.used <= ?5",
  ).bind(day, who, allowance, amount, cap);
  const [person, all] = await db.batch([take(user, LIMITS.perPerson[allowance]), take(EVERYONE, LIMITS.everyone[allowance])]);
  if (person.meta.changes && all.meta.changes) return amount;
  if (person.meta.changes || all.meta.changes) await release(env, person.meta.changes ? user : EVERYONE, allowance, amount, { only: true });
  return refusal(person.meta.changes ? "everyone" : allowance);
}

/** Give back what a request reserved but did not spend (OpenAI failed). */
export async function release(env: Cloudflare.Env, user: string, allowance: Allowance, amount: number, { only = false } = {}) {
  const whom = only ? [user] : [user, EVERYONE];
  await database(env).prepare(
    `UPDATE usage SET used = MAX(0, used - ?) WHERE day = ? AND kind = ? AND who IN (${whom.map(() => "?").join(", ")})`,
  ).bind(amount, singaporeDay(), allowance, ...whom).run();
}
