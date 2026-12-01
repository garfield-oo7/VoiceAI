// The Site's server routes and the checks every one of them passes first.
import { chat, endSession, getWeather, heartbeat, lookupRoute, me, observeSession, sessionConfig, startSession } from "./live-routes";
import { refusal, visitor, weekState } from "./open-week";

type Route = {
  method: "GET" | "POST";
  /** A route that spends the owner's key (or reaches OpenAI for the call) needs a signed-in visitor and an open week. */
  signedIn: boolean;
  handle(request: Request, env: Cloudflare.Env, user: string, ctx: ExecutionContext): Promise<Response>;
};

/** The Site's server routes. Everything else under these prefixes (books, Create, the Library, XIAO frames) is 404. */
const ROUTES: Record<string, Route> = {
  "/api/auth/me": { method: "GET", signedIn: false, handle: me },
  "/session": { method: "POST", signedIn: true, handle: startSession },
  "/session/config": { method: "POST", signedIn: true, handle: sessionConfig },
  "/session/heartbeat": { method: "POST", signedIn: true, handle: heartbeat },
  "/session/observe": { method: "POST", signedIn: true, handle: observeSession },
  "/session/end": { method: "POST", signedIn: true, handle: endSession },
  "/weather": { method: "GET", signedIn: true, handle: getWeather },
  "/api/lookup": { method: "POST", signedIn: true, handle: lookupRoute },
  "/api/chat": { method: "POST", signedIn: true, handle: chat },
};
const SERVER_PATHS = /^\/(api|session|library|frame|memories)\b/;

/**
 * A POST must come from this Site's own pages and carry JSON: 403 for a cross-site one (Sec-Fetch-Site, or the Origin
 * where a browser sends no Sec-Fetch-Site), 415 for any other body type (a form or text/plain post). Null when it passes.
 */
function refuseForeign(request: Request) {
  const site = request.headers.get("Sec-Fetch-Site");
  const sameSite = site ? site === "same-origin" : request.headers.get("Origin") === new URL(request.url).origin;
  if (!sameSite) return Response.json({ error: "Cross-site requests are not accepted." }, { status: 403 });
  const type = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return Response.json({ error: "Send JSON." }, { status: 415 });
  return null;
}

async function serve(route: Route, request: Request, env: Cloudflare.Env, ctx: ExecutionContext) {
  if (request.method !== route.method) return new Response(null, { status: 405, headers: { Allow: route.method } });
  const foreign = route.method === "POST" ? refuseForeign(request) : null;
  if (foreign) return foreign;
  try {
    const user = visitor(request);
    if (!route.signedIn) return await route.handle(request, env, user ?? "", ctx);
    if (!user) return refusal("signIn");
    if (route.handle === endSession) return await endSession(request, env, user, ctx);
    const state = await weekState(env);
    if (state !== "open") return refusal(state);
    return await route.handle(request, env, user, ctx);
  } catch (error) {
    // Fail closed: when the week's state cannot be read (no D1, a D1 error), nothing spends.
    console.error("Site route failed", new URL(request.url).pathname, error instanceof Error ? error.message : "Unknown error");
    return Response.json({ error: "Sidekick is unavailable right now. Please try again later." }, { status: 503 });
  }
}

/** The response for one of the Site's server paths, or null for a page the app serves. */
export function serverRoute(request: Request, env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> | Response | null {
  const { pathname } = new URL(request.url);
  const route = ROUTES[pathname];
  if (route) return serve(route, request, env, ctx);
  if (SERVER_PATHS.test(pathname)) return Response.json({ error: "Not found" }, { status: 404 });
  return null;
}
