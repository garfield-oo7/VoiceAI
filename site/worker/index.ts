import handler from "vinext/server/fetch-handler";
import { runWithConnectorBinding } from "../lib/connector-context";
import type { ConnectorBinding } from "../lib/connector-contract.mjs";
import { chat, getWeather, heartbeat, lookupRoute, me, sessionConfig, startSession } from "./live-routes";
import { refusal, visitor, weekState } from "./open-week";

type Route = {
  method: "GET" | "POST";
  /** A route that spends the owner's key (or reaches OpenAI for the call) needs a signed-in visitor and an open week. */
  signedIn: boolean;
  handle(request: Request, env: Cloudflare.Env, user: string): Promise<Response>;
};

/** The Site's server routes. Everything else under these prefixes (books, Create, the Library, XIAO frames) is 404. */
const ROUTES: Record<string, Route> = {
  "/api/auth/me": { method: "GET", signedIn: false, handle: me },
  "/session": { method: "POST", signedIn: true, handle: startSession },
  "/session/config": { method: "POST", signedIn: true, handle: sessionConfig },
  "/session/heartbeat": { method: "POST", signedIn: true, handle: heartbeat },
  "/weather": { method: "GET", signedIn: true, handle: getWeather },
  "/api/lookup": { method: "POST", signedIn: true, handle: lookupRoute },
  "/api/chat": { method: "POST", signedIn: true, handle: chat },
};
const SERVER_PATHS = /^\/(api|session|library|frame|memories)\b/;

async function serve(route: Route, request: Request, env: Cloudflare.Env) {
  if (request.method !== route.method) return new Response(null, { status: 405, headers: { Allow: route.method } });
  try {
    const user = visitor(request);
    if (!route.signedIn) return await route.handle(request, env, user ?? "");
    if (!user) return refusal("signIn");
    const state = await weekState(env);
    if (state !== "open") return refusal(state);
    return await route.handle(request, env, user);
  } catch (error) {
    // Fail closed: when the limits cannot be read (no D1, a D1 error), nothing spends.
    console.error("Site route failed", new URL(request.url).pathname, error instanceof Error ? error.message : "Unknown error");
    return Response.json({ error: "Sidekick is unavailable right now. Please try again later." }, { status: 503 });
  }
}

const worker = {
  fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext<{ CONNECTORS?: ConnectorBinding }>) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];
    if (route) return serve(route, request, env);
    if (SERVER_PATHS.test(url.pathname)) return Response.json({ error: "Not found" }, { status: 404 });
    let binding = ctx.props?.CONNECTORS;
    // Local preview emulates the same request-scoped capability. This branch and
    // the auxiliary service binding are absent from production builds.
    if (import.meta.env.DEV && !binding && env.CONNECTORS) {
      const preview = env.CONNECTORS;
      const expiresAt = Date.now() + 60_000;
      binding = {
        async getContext() {
          if (Date.now() >= expiresAt) return { status: "request_context_expired" };
          return preview.getContext?.() ?? { status: "binding_unavailable" };
        },
        async invoke(connectorId, actionName, args) {
          if (Date.now() >= expiresAt) {
            return { status: "request_context_expired", message: "This request has expired. Please try again." };
          }
          return preview.invoke(connectorId, actionName, args);
        },
      };
    }
    return runWithConnectorBinding(binding, () => handler.fetch(request, env, ctx));
  },
};

export default worker;
