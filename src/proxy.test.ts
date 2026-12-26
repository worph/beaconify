import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createMcpProxy } from "./proxy.js";
import type { Config } from "./config.js";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
}

/** Run fn against a sidecar proxying to an upstream that answers with handler. */
async function withSidecar(
  upstreamUrl: string,
  handler: http.RequestListener,
  fn: (sidecarOrigin: string) => Promise<void>,
): Promise<void> {
  const upstream = http.createServer(handler);
  const upstreamPort = await listen(upstream);

  const config = {
    upstreamUrl: new URL(upstreamUrl.replace("PORT", String(upstreamPort))),
    authValue: undefined,
    path: "/mcp",
  } as unknown as Config;
  const app = express();
  app.use(config.path, createMcpProxy(config));
  const sidecar = http.createServer(app);
  const sidecarPort = await listen(sidecar);

  try {
    await fn(`http://127.0.0.1:${sidecarPort}`);
  } finally {
    sidecar.close();
    upstream.close();
    sidecar.closeAllConnections();
    upstream.closeAllConnections();
  }
}

async function forwardedUrl(upstreamUrl: string, requestPath: string): Promise<string> {
  let seen = "";
  await withSidecar(
    upstreamUrl,
    (req, res) => {
      seen = req.url ?? "";
      res.end("ok");
    },
    async (origin) => {
      const res = await fetch(`${origin}${requestPath}`);
      await res.text();
    },
  );
  return seen;
}

/** Resolve when the message closes, reject if it is still open after 3 s. */
function closed(message: http.IncomingMessage | http.ServerResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("still open after 3 s")), 3000);
    message.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test("proxy forwards to the upstream path without a query", async () => {
  assert.equal(await forwardedUrl("http://127.0.0.1:PORT/upstream", "/mcp"), "/upstream");
});

test("proxy keeps the query of BEACONIFY_UPSTREAM_URL", async () => {
  assert.equal(
    await forwardedUrl("http://127.0.0.1:PORT/mcp?apiKey=SECRET", "/mcp"),
    "/mcp?apiKey=SECRET",
  );
});

test("proxy keeps the query of the incoming request", async () => {
  assert.equal(
    await forwardedUrl("http://127.0.0.1:PORT/mcp", "/mcp?sessionId=abc"),
    "/mcp?sessionId=abc",
  );
});

test("proxy merges the upstream and incoming queries", async () => {
  assert.equal(
    await forwardedUrl("http://127.0.0.1:PORT/mcp?apiKey=SECRET", "/mcp?sessionId=abc"),
    "/mcp?apiKey=SECRET&sessionId=abc",
  );
});

test("proxy closes the client connection when the upstream dies mid-response", async () => {
  let upstreamRes: http.ServerResponse | undefined;
  await withSidecar(
    "http://127.0.0.1:PORT/mcp",
    (_req, res) => {
      upstreamRes = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
    },
    async (origin) => {
      const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        http.get(`${origin}/mcp`, resolve).on("error", reject);
      });
      res.on("error", () => {}); // "aborted" is the expected outcome
      const clientClosed = closed(res);
      res.once("data", () => upstreamRes?.destroy());
      await clientClosed;
      assert.equal(res.complete, false);
    },
  );
});

test("proxy aborts the upstream request when the client leaves before headers", async () => {
  let onReceived: (res: http.ServerResponse) => void;
  const received = new Promise<http.ServerResponse>((resolve) => (onReceived = resolve));
  await withSidecar(
    "http://127.0.0.1:PORT/mcp",
    (req, res) => {
      // Take the whole body, then never answer.
      req.resume().on("end", () => onReceived(res));
    },
    async (origin) => {
      const client = http.request(`${origin}/mcp`, { method: "POST" });
      client.on("error", () => {}); // "socket hang up" is the expected outcome
      client.end("{}");
      const upstreamClosed = closed(await received);
      client.destroy();
      await upstreamClosed;
    },
  );
});
