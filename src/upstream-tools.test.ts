import { test } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { fetchUpstreamTools, type McpTool } from "./upstream-tools.js";

type Reply = { status?: number; body: string };

const INIT_OK: Reply = { body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) };
const LIST_OK: Reply = {
  body: JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "echo" }] } }),
};

/** Fake stateful upstream: records JSON-RPC methods and the DELETE it receives. */
async function withUpstream(
  replies: { initialize: Reply; list: Reply },
  fn: (
    fetchTools: () => Promise<McpTool[]>,
    deleted: Promise<http.IncomingHttpHeaders>,
    methods: string[],
  ) => Promise<void>,
): Promise<void> {
  const methods: string[] = [];
  let onDelete: (headers: http.IncomingHttpHeaders) => void;
  let deleteTimer: NodeJS.Timeout | undefined;
  const deleted = new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
    onDelete = resolve;
    deleteTimer = setTimeout(() => reject(new Error("no DELETE received within 3 s")), 3000);
  });
  deleted.catch(() => {});

  const server = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
      onDelete(req.headers);
      res.writeHead(405).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const method = (JSON.parse(raw) as { method: string }).method;
    methods.push(method);
    if (method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const reply = method === "initialize" ? replies.initialize : replies.list;
    const headers: http.OutgoingHttpHeaders = { "content-type": "application/json" };
    if (method === "initialize") headers["mcp-session-id"] = "session-1";
    res.writeHead(reply.status ?? 200, headers).end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    await fn(
      () =>
        fetchUpstreamTools({
          upstreamUrl: new URL(`http://127.0.0.1:${port}/mcp`),
          authValue: "Bearer token",
          protocolVersion: "2025-03-26",
        }),
      deleted,
      methods,
    );
  } finally {
    clearTimeout(deleteTimer);
    server.close();
    server.closeAllConnections();
  }
}

test("fetchUpstreamTools deletes its session after a successful fetch", async () => {
  await withUpstream({ initialize: INIT_OK, list: LIST_OK }, async (fetchTools, deleted) => {
    assert.deepEqual(await fetchTools(), [{ name: "echo" }]);
    const headers = await deleted;
    assert.equal(headers["mcp-session-id"], "session-1");
    assert.equal(headers.authorization, "Bearer token");
  });
});

test("fetchUpstreamTools deletes its session after a failed tools/list", async () => {
  const list = { status: 500, body: "" };
  await withUpstream({ initialize: INIT_OK, list }, async (fetchTools, deleted) => {
    await assert.rejects(fetchTools(), /tools\/list returned HTTP 500/);
    assert.equal((await deleted)["mcp-session-id"], "session-1");
  });
});

test("fetchUpstreamTools reports a JSON-RPC error returned by initialize", async () => {
  const initialize = {
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Unsupported protocol version" },
    }),
  };
  await withUpstream({ initialize, list: LIST_OK }, async (fetchTools, _deleted, methods) => {
    await assert.rejects(fetchTools(), {
      message: "initialize JSON-RPC error: Unsupported protocol version",
    });
    assert.deepEqual(methods, ["initialize"]);
  });
});

test("fetchUpstreamTools tolerates an empty or unparseable initialize body", async () => {
  for (const body of ["", "not json"]) {
    await withUpstream({ initialize: { body }, list: LIST_OK }, async (fetchTools) => {
      assert.deepEqual(await fetchTools(), [{ name: "echo" }]);
    });
  }
});
