/**
 * Operator-facing status endpoints. Not advertised to Beacon, not part of the
 * MCP surface — just a small JSON view of what the sidecar currently knows.
 */
import { Router, type Request, type Response } from "express";
import type { Config } from "./config.js";
import type { McpTool } from "./upstream-tools.js";

export interface SidecarState {
  tools: McpTool[];
  lastRefreshAt: string | null;
  lastError: string | null;
}

/** The URL without the parts that can carry a credential (userinfo, query, hash). */
export function redactUrl(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Replace every occurrence of the full URL in a message with its redacted form. */
export function redactUrlInMessage(message: string, url: URL): string {
  return message.split(url.toString()).join(redactUrl(url));
}

export function createStatusRouter(config: Config, getState: () => SidecarState): Router {
  const router = Router();

  router.get("/healthz", (_req: Request, res: Response) => {
    res.type("text/plain").send("OK");
  });

  router.get("/api/status", (_req: Request, res: Response) => {
    const state = getState();
    res.json({
      name: config.name,
      upstreamUrl: redactUrl(config.upstreamUrl),
      upstreamHealthy: state.lastError === null && state.lastRefreshAt !== null,
      toolCount: state.tools.length,
      lastRefreshAt: state.lastRefreshAt,
      lastError: state.lastError,
    });
  });

  router.get("/api/tools", (_req: Request, res: Response) => {
    res.json({ tools: getState().tools });
  });

  return router;
}
