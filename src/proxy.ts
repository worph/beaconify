/**
 * HTTP /mcp proxy from sidecar to upstream MCP. Mounted at config.path, forwards
 * to the path component of config.upstreamUrl. If BEACONIFY_AUTH is set, injects
 * it as the Authorization header on every forwarded request.
 *
 * Must be mounted BEFORE express.json() — streamable HTTP MCP needs the raw
 * stream and may return SSE bodies that must not be buffered.
 */
import { createProxyMiddleware, type Options } from "http-proxy-middleware";
import type { RequestHandler } from "express";
import type { Config } from "./config.js";

export function createMcpProxy(config: Config): RequestHandler {
  const upstreamOrigin = `${config.upstreamUrl.protocol}//${config.upstreamUrl.host}`;
  const upstreamPath = config.upstreamUrl.pathname || "/mcp";
  const upstreamQuery = config.upstreamUrl.search.slice(1);

  const opts: Options = {
    target: upstreamOrigin,
    changeOrigin: true,
    ws: true,
    xfwd: false,
    // pathRewrite returns the whole forwarded path, query included: keep the
    // query of BEACONIFY_UPSTREAM_URL and append the one of the incoming request.
    pathRewrite: (path) => {
      const q = path.indexOf("?");
      const incomingQuery = q === -1 ? "" : path.slice(q + 1);
      const query = [upstreamQuery, incomingQuery].filter(Boolean).join("&");
      return query ? `${upstreamPath}?${query}` : upstreamPath;
    },
    on: {
      proxyReq: (proxyReq, _req, res) => {
        if (config.authValue) {
          proxyReq.setHeader("Authorization", config.authValue);
        }
        // http-proxy does not cancel the upstream request when the client
        // leaves before response headers, so tie the two lifetimes together.
        res.on("close", () => {
          if (!res.writableFinished) proxyReq.destroy();
        });
      },
      proxyRes: (proxyRes, _req, res) => {
        // http-proxy pipes the response, and pipe() does not propagate a
        // premature close. Headers are already sent, so a 502 is not possible:
        // drop the connection to tell the client the response is incomplete.
        proxyRes.on("close", () => {
          if (!proxyRes.complete && !res.destroyed) {
            console.warn("MCP proxy error: upstream closed mid-response");
            res.destroy();
          }
        });
      },
      error: (err, _req, res) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("MCP proxy error:", msg);
        if (res && "writeHead" in res && !res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "upstream_unreachable",
              message: `Could not reach upstream MCP at ${upstreamOrigin}${upstreamPath}: ${msg}`,
            }),
          );
        }
      },
    },
  };

  return createProxyMiddleware(opts);
}
