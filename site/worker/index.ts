import handler from "vinext/server/fetch-handler";
import { runWithConnectorBinding } from "../lib/connector-context";
import type { ConnectorBinding } from "../lib/connector-contract.mjs";
import { sweep } from "./calls";
import { serverRoute } from "./routes";

const worker = {
  fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext<{ CONNECTORS?: ConnectorBinding }>) {
    const response = serverRoute(request, env);
    // The end route persists its request first. Its hangup can then outlive the pagehide response.
    const sweepAfterRoute = () => sweep(env).catch((error) => {
      console.error("Could not sweep voice calls", error instanceof Error ? error.message : "Unknown error");
    });
    if (response) {
      const settled = Promise.resolve(response);
      ctx.waitUntil(settled.then(sweepAfterRoute, sweepAfterRoute));
      return settled;
    }
    ctx.waitUntil(sweepAfterRoute());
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
