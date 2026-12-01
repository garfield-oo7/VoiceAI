// The Site's way to the OpenAI API on the owner's key. Every paid request goes through paidFetch, which checks that
// the week is still open right before it sends, and says when a request never reached OpenAI (only those are refunded).
import { OPENAI_API } from "../lib/assistant.mjs";
import { closed } from "./open-week";

/** The OpenAI API: api.openai.com, or in a local preview OPENAI_BASE_URL (a stand-in for testing failures). */
export function openai(env: Cloudflare.Env) {
  return (import.meta.env.DEV && env.OPENAI_BASE_URL?.trim()) || OPENAI_API;
}

export function apiKey(env: Cloudflare.Env) {
  return env.OPENAI_API_KEY?.trim() || null;
}

/** A paid request that never reached OpenAI: the week had closed (`refusal` says so), or the network failed first. */
export class NotSent extends Error {
  refusal: Response | null;
  constructor(refusal: Response | null, options?: ErrorOptions) {
    super("The request was not sent to OpenAI", options);
    this.name = "NotSent";
    this.refusal = refusal;
  }
}

/** fetch for a paid OpenAI request: refused with NotSent when the week is no longer open or the request never left. */
export function paidFetch(env: Cloudflare.Env): typeof fetch {
  return async (input, init) => {
    const refused = await closed(env);
    if (refused) throw new NotSent(refused);
    try {
      return await fetch(input, init);
    } catch (error) {
      if (error instanceof TypeError) throw new NotSent(null, { cause: error });
      throw error;
    }
  };
}
