declare namespace Cloudflare {
  interface Env {
    OPENAI_API_KEY?: string;
    OPENAI_REALTIME_MODEL?: string;
    /** When the open week ends: an ISO date-time. See worker/open-week.ts. */
    OPEN_UNTIL?: string;
    /** Keys the visitor ids /api/auth/me hands out. Set once and never change it: a new value forgets every visitor's saved chats. */
    VISITOR_SECRET?: string;
    /** Local preview only: a stand-in for the OpenAI API, for testing its failures. */
    OPENAI_BASE_URL?: string;
    DB?: D1Database;
    BUCKET?: R2Bucket;
  }
}
