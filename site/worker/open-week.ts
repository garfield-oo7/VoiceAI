// Sidekick's open week on the Site: the owner's OpenAI key pays, so every route that spends it needs a signed-in
// ChatGPT visitor and an open week. There are no daily limits: the OpenAI project's spend limit bounds the spending,
// and when OpenAI says it is reached, the Site pauses.
//
// OPEN_UNTIL (a Site setting, not code) is when the week ends, as an ISO date-time such as 2026-12-09T00:00:00+08:00.
// Unset or unreadable counts as ended, so a missing setting never spends.

/** After OpenAI answers that the project's spend limit is reached, the Site waits this long before asking it again. */
const PAUSE_MINUTES = 10;

export type WeekState = "open" | "ended" | "paused";

export const SIGN_IN = "/signin-with-chatgpt?return_to=%2F";
export const SIGN_OUT = "/signout-with-chatgpt?return_to=%2F";
const USER_HEADER = "oai-authenticated-user-id";
const SINGAPORE_OFFSET_MS = 8 * 60 * 60 * 1000;

export const NOTICE = {
  ended: "Sidekick's open preview has ended. Thanks for trying it.",
  paused: "Sidekick is paused for a moment. Please try again later.",
  signIn: "Sign in with ChatGPT to use Sidekick.",
};

/** A refusal the page shows as is and never retries. */
export function refusal(reason: keyof typeof NOTICE) {
  const status = reason === "signIn" ? 401 : reason === "ended" ? 403 : 503;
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
  return pausedAt && now - Date.parse(pausedAt) < PAUSE_MINUTES * 60_000 ? "paused" : "open";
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
