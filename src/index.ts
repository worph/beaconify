import express from "express";
import { loadConfig } from "./config.js";
import { createMcpProxy } from "./proxy.js";
import { createDiscoveryResponder } from "./responder.js";
import { createStatusRouter, redactUrl, redactUrlInMessage, type SidecarState } from "./status.js";
import { fetchUpstreamTools, type McpTool } from "./upstream-tools.js";

const TOOL_FETCH_INITIAL_DELAY_MS = 1500;
const TOOL_FETCH_MAX_DELAY_MS = 60_000;

async function main(): Promise<void> {
  const config = loadConfig();

  console.log(`Starting beaconify (name=${config.name}) → ${redactUrl(config.upstreamUrl)}`);

  const state: SidecarState = {
    tools: [],
    lastRefreshAt: null,
    lastError: null,
  };

  // Mount order is load-bearing:
  //   /mcp proxy MUST come before express.json() — SSE responses must not be
  //   buffered and request bodies must reach the proxy as a raw stream.
  const app = express();
  app.use(config.path, createMcpProxy(config));
  app.use(express.json({ limit: "2mb" }));
  app.use(createStatusRouter(config, () => state));

  const server = app.listen(config.port, () => {
    console.log(`Beaconify listening on :${config.port}${config.path}`);
  });

  const responder = createDiscoveryResponder({
    name: config.name,
    description: config.description,
    port: config.port,
    path: config.path,
    listenPort: config.discoveryPort,
    getTools: () => state.tools,
  });

  // Monotonic counter invalidates in-flight retry loops when a newer refresh
  // starts, so we never race an old slow fetch against a fresh successful one.
  let refreshGeneration = 0;
  let periodicRefreshTimer: NodeJS.Timeout | null = null;

  const refreshTools = async (generation: number): Promise<void> => {
    let delay = TOOL_FETCH_INITIAL_DELAY_MS;
    let attempt = 0;
    while (generation === refreshGeneration) {
      attempt++;
      try {
        const tools: McpTool[] = await fetchUpstreamTools({
          upstreamUrl: config.upstreamUrl,
          authValue: config.authValue,
          protocolVersion: config.protocolVersion,
        });
        if (generation !== refreshGeneration) return;
        state.tools = tools;
        state.lastRefreshAt = new Date().toISOString();
        state.lastError = null;
        console.log(`Fetched ${tools.length} tools from upstream MCP (attempt ${attempt}).`);
        return;
      } catch (err) {
        if (generation !== refreshGeneration) return;
        // undici's fetch rejects with a generic "fetch failed"; the actual
        // network reason (ECONNREFUSED, ENOTFOUND, …) lives in err.cause.
        let msg = err instanceof Error ? err.message : String(err);
        if (err instanceof Error && err.cause instanceof Error) {
          msg += `: ${err.cause.message}`;
        }
        // fetch can quote the full URL, credentials included, and lastError is
        // served unauthenticated by /api/status.
        msg = redactUrlInMessage(msg, config.upstreamUrl);
        state.lastError = msg;
        console.warn(
          `Upstream tools/list attempt ${attempt} failed: ${msg}. Retrying in ${Math.round(delay / 1000)}s.`,
        );
        await sleep(delay);
        delay = Math.min(delay * 2, TOOL_FETCH_MAX_DELAY_MS);
      }
    }
  };

  const triggerRefresh = (): void => {
    refreshGeneration++;
    const generation = refreshGeneration;
    void refreshTools(generation);
  };

  // First fetch after a short delay — gives the upstream container time to boot.
  setTimeout(triggerRefresh, config.initialDelayMs).unref?.();

  // Periodic re-fetch catches upstream catalog changes without a restart.
  periodicRefreshTimer = setInterval(triggerRefresh, config.refreshIntervalMs);
  periodicRefreshTimer.unref?.();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    // A second signal must not close the already closed responder: that throws.
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    if (periodicRefreshTimer) clearInterval(periodicRefreshTimer);
    responder.close();
    server.close(() => process.exit(0));
    // Backstop: if server.close hangs (open keep-alive sockets), exit anyway.
    setTimeout(() => process.exit(0), 2000).unref?.();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
