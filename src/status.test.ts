import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createStatusRouter, redactUrlInMessage } from "./status.js";
import { fetchUpstreamTools } from "./upstream-tools.js";
import type { Config } from "./config.js";

test("/api/status returns the upstream URL without userinfo or query", async () => {
  const config = {
    name: "x",
    upstreamUrl: new URL("http://user:DUMMYPASS@upstream:8080/mcp?apiKey=DUMMYKEY"),
  } as unknown as Config;
  const app = express();
  app.use(createStatusRouter(config, () => ({ tools: [], lastRefreshAt: null, lastError: null })));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/status`);
    const body = (await res.json()) as { upstreamUrl: string };
    assert.equal(body.upstreamUrl, "http://upstream:8080/mcp");
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("redactUrlInMessage removes the credentials fetch quotes in its error", async () => {
  const upstreamUrl = new URL("http://user:DUMMYPASS@127.0.0.1:9/mcp?apiKey=DUMMYKEY");
  await assert.rejects(
    fetchUpstreamTools({ upstreamUrl, protocolVersion: "2024-11-05" }),
    (err: Error) => {
      assert.match(err.message, /DUMMYPASS/);
      const redacted = redactUrlInMessage(err.message, upstreamUrl);
      assert.doesNotMatch(redacted, /DUMMYPASS|DUMMYKEY/);
      assert.ok(redacted.includes("http://127.0.0.1:9/mcp"));
      return true;
    },
  );
});
