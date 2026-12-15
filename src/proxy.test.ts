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

async function forwardedUrl(upstreamUrl: string, requestPath: string): Promise<string> {
  let seen = "";
  const upstream = http.createServer((req, res) => {
    seen = req.url ?? "";
    res.end("ok");
  });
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
    const res = await fetch(`http://127.0.0.1:${sidecarPort}${requestPath}`);
    await res.text();
    return seen;
  } finally {
    sidecar.close();
    upstream.close();
    sidecar.closeAllConnections();
    upstream.closeAllConnections();
  }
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
