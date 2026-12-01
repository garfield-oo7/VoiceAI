// Sidekick's open week on the Site: the owner's OpenAI key pays, so every route that spends it needs a signed-in
// ChatGPT visitor, an open week, and room under today's limits. Change the limits here; nowhere else holds them.
//
// OPEN_UNTIL (a Site setting, not code) is when the week ends, as an ISO date-time such as 2026-12-09T00:00:00+08:00.
// Unset or unreadable counts as ended, so a missing setting never spends.

export const LIMITS = {
  /** Each ChatGPT user, per Singapore day. */
  perPerson: { voiceSeconds: 20 * 60, chats: 40, lookups: 40, sessions: 10 },
  /**
   * Everyone together, per Singapore day. Voice time is paid ahead in slices, and the worker hangs up a call whose
   * paid time ran out at the next request it serves. With no request at all to notice, OpenAI still ends every call
   * at 60 minutes, so the worst case for voice is `sessions` calls of 60 minutes: 30 hours a day.
   */
  everyone: { voiceSeconds: 120 * 60, chats: 1500, lookups: 1500, sessions: 30 },
  /** Voice time is paid this much at a time: when a call starts, and then each time its page reports in. */
  sliceSeconds: 30,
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

export function database(env: Cloudflare.Env) {
  if (!env.DB) throw new Error("The D1 binding DB is missing");
  return env.DB;
}

export function singaporeDay(now = Date.now()) {
  return new Date(now + SINGAPORE_OFFSET_MS).toISOString().slice(0, 10);
}

export async function weekState(env: Cloudflare.Env, now = Date.now()): Promise<WeekState> {
  if (!(now < Date.parse(env.OPEN_UNTIL ?? ""))) return "ended";
  const pausedAt = await database(env).prepare("SELECT value FROM site_state WHERE key = 'paused_at'").first<string>("value");
  return pausedAt && now - Date.parse(pausedAt) < LIMITS.pauseMinutes * 60_000 ? "paused" : "open";
}

/** The refusal to send when the week is no longer open, or null: checked again right before each paid OpenAI call. */
export async function closed(env: Cloudflare.Env) {
  const state = await weekState(env);
  return state === "open" ? null : refusal(state);
}

/** OpenAI said the project's spend limit is reached: every spending route answers "paused" for a while. */
export async function pause(env: Cloudflare.Env) {
  await database(env).prepare("INSERT OR REPLACE INTO site_state (key, value) VALUES ('paused_at', ?)")
    .bind(new Date().toISOString()).run();
}

export function spendLimitReached(status: number, code: unknown) {
  return status === 429 && code === "project_spend_limit_exceeded";
}

/** What `user` and everyone have left of `allowance` on `day`. */
async function left(db: D1Database, day: string, user: string, allowance: Allowance) {
  const { results } = await db.prepare("SELECT who, used FROM usage WHERE day = ? AND kind = ? AND who IN (?, ?)")
    .bind(day, allowance, user, EVERYONE).all<{ who: string; used: number }>();
  const used = (who: string) => results.find((row) => row.who === who)?.used ?? 0;
  return { mine: LIMITS.perPerson[allowance] - used(user), everyone: LIMITS.everyone[allowance] - used(EVERYONE) };
}

/** What a request took of an allowance, and the Singapore day it was taken from: what release() gives back. */
export type Taken = { amount: number; day: string };

/**
 * Take `want` of `allowance` from today's limits for `user` and for everyone, before the OpenAI call that spends it.
 * With `partial`, as much as is left (at most `want`) is taken. Resolves what was taken, or the refusal to send.
 */
export async function reserve(
  env: Cloudflare.Env, user: string, allowance: Allowance, want: number, { partial = false } = {},
): Promise<Taken | Response> {
  const db = database(env);
  const day = singaporeDay();
  const caps = [LIMITS.perPerson[allowance], LIMITS.everyone[allowance]];
  for (let attempt = 0; ; attempt++) {
    const { mine, everyone } = await left(db, day, user, allowance);
    const amount = Math.min(want, mine, everyone);
    if (amount <= 0 || (!partial && amount < want) || attempt === 3) {
      return refusal(everyone < want && everyone <= mine ? "everyone" : allowance);
    }
    // Both rows grow together or neither does: one statement, whose checks read the rows as they were before it.
    const [, taken] = await db.batch([
      db.prepare("INSERT OR IGNORE INTO usage (day, who, kind, used) VALUES (?1, ?2, ?3, 0), (?1, ?4, ?3, 0)")
        .bind(day, user, allowance, EVERYONE),
      db.prepare(
        "UPDATE usage SET used = used + ?5 WHERE day = ?1 AND kind = ?3 AND who IN (?2, ?4)" +
        " AND (SELECT used FROM usage WHERE day = ?1 AND kind = ?3 AND who = ?2) + ?5 <= ?6" +
        " AND (SELECT used FROM usage WHERE day = ?1 AND kind = ?3 AND who = ?4) + ?5 <= ?7",
      ).bind(day, user, allowance, EVERYONE, amount, ...caps),
    ]);
    if (taken.meta.changes === 2) return { amount, day };
    // Another request took some meanwhile: read what is left and try again.
  }
}

/** Give back what a request took but did not spend, to the day it was taken from. */
export async function release(env: Cloudflare.Env, user: string, allowance: Allowance, { amount, day }: Taken) {
  if (amount <= 0) return;
  await database(env).prepare(
    "UPDATE usage SET used = MAX(0, used - ?) WHERE day = ? AND kind = ? AND who IN (?, ?)",
  ).bind(amount, day, allowance, user, EVERYONE).run();
}
