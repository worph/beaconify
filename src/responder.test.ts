import { test } from "node:test";
import assert from "node:assert/strict";
import * as dgram from "node:dgram";
import type { AddressInfo } from "node:net";
import { buildManifest, createDiscoveryResponder, MAX_MANIFEST_BYTES } from "./responder.js";
import type { McpTool } from "./upstream-tools.js";

const base = { name: "x", description: "d", port: 9099, path: "/mcp" };

// Largest payload of one IPv4 UDP datagram (65535 - 8 UDP header - 20 IP header).
// Anything larger makes send() fail with EMSGSIZE, so Beacon never sees the server.
const UDP_IPV4_MAX_PAYLOAD = 65507;

// Independent FNV-1a 32-bit reference, so the test does not reuse the code under test.
function fnv1a32(buf: Buffer): number {
  let h = 2166136261;
  for (const b of buf) {
    h ^= b;
    h = Number((BigInt(h) * 16777619n) & 0xffffffffn);
  }
  return h;
}

test("MAX_MANIFEST_BYTES fits in one IPv4 UDP datagram", () => {
  assert.ok(
    MAX_MANIFEST_BYTES <= UDP_IPV4_MAX_PAYLOAD,
    `MAX_MANIFEST_BYTES is ${MAX_MANIFEST_BYTES}, over the ${UDP_IPV4_MAX_PAYLOAD}-byte UDP limit`,
  );
});

test("buildManifest keeps full tool definitions for a small catalog", () => {
  const tools: McpTool[] = [{ name: "a", description: "A", inputSchema: { type: "object" } }];
  const m = JSON.parse(buildManifest({ ...base, getTools: () => tools }));
  assert.equal(m.type, "announce");
  assert.equal(m.name, "x");
  assert.equal(m.description, "d");
  assert.equal(m.port, 9099);
  assert.equal("path" in m, false);
  assert.deepEqual(m.tools, tools);
});

test("buildManifest emits a non-default path", () => {
  const m = JSON.parse(buildManifest({ ...base, path: "/other", getTools: () => [] }));
  assert.equal(m.path, "/other");
});

test("buildManifest drops inputSchema when the full catalog exceeds one datagram", () => {
  const tools: McpTool[] = Array.from({ length: 40 }, (_, i) => ({
    name: `tool${i}`,
    description: `desc ${i}`,
    inputSchema: { type: "object", description: "s".repeat(2000) },
  }));
  const raw = buildManifest({ ...base, getTools: () => tools });
  assert.ok(Buffer.byteLength(raw) <= MAX_MANIFEST_BYTES, `manifest is ${Buffer.byteLength(raw)} bytes`);
  assert.ok(Buffer.byteLength(raw) <= UDP_IPV4_MAX_PAYLOAD, `manifest is ${Buffer.byteLength(raw)} bytes`);
  const m = JSON.parse(raw);
  assert.deepEqual(
    m.tools,
    tools.map((t) => ({ name: t.name, description: t.description })),
  );
});

test("buildManifest announces no tools when even names and descriptions are too big", () => {
  const tools: McpTool[] = Array.from({ length: 3 }, (_, i) => ({
    name: `tool${i}`,
    description: "d".repeat(30000),
  }));
  const raw = buildManifest({ ...base, getTools: () => tools });
  assert.ok(Buffer.byteLength(raw) <= MAX_MANIFEST_BYTES);
  assert.ok(Buffer.byteLength(raw) <= UDP_IPV4_MAX_PAYLOAD);
  assert.deepEqual(JSON.parse(raw).tools, []);
});

test("buildManifest accepts a manifest of exactly MAX_MANIFEST_BYTES", () => {
  const overhead = Buffer.byteLength(
    JSON.stringify({ type: "announce", name: "x", description: "d", port: 9099, tools: [{ name: "a", inputSchema: "" }] }),
  );
  const tools: McpTool[] = [{ name: "a", inputSchema: "s".repeat(MAX_MANIFEST_BYTES - overhead) }];
  const raw = buildManifest({ ...base, getTools: () => tools });
  assert.equal(Buffer.byteLength(raw), MAX_MANIFEST_BYTES);
  assert.deepEqual(JSON.parse(raw).tools, tools);
});

test("discovery responder answers ack, manifest and legacy discovery requests", async (t) => {
  const opts = {
    ...base,
    listenPort: 0,
    getTools: (): McpTool[] => [{ name: "a", description: "A", inputSchema: { type: "object" } }],
  };
  const expected = buildManifest(opts);

  const server = createDiscoveryResponder(opts);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const serverPort = (server.address() as AddressInfo).port;

  const client = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => client.bind(0, "127.0.0.1", () => resolve()));
  t.after(() => {
    client.close();
    server.close();
  });

  const request = (msg: unknown) =>
    new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply")), 2000);
      client.once("message", (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      client.send(JSON.stringify(msg), serverPort, "127.0.0.1");
    });

  const ack = await request({ type: "discovery", ack: true });
  assert.equal(ack.length, 8);
  assert.equal(ack.subarray(0, 4).toString(), "BCNA");
  assert.equal(ack.readUInt32BE(4), fnv1a32(Buffer.from(expected)));

  const manifest = await request({ type: "manifest" });
  assert.equal(manifest.toString(), expected);

  const legacy = await request({ type: "discovery" });
  assert.equal(legacy.toString(), expected);
});

test("reference FNV-1a matches the published test vectors", () => {
  assert.equal(fnv1a32(Buffer.from("")), 0x811c9dc5);
  assert.equal(fnv1a32(Buffer.from("a")), 0xe40c292c);
  assert.equal(fnv1a32(Buffer.from("foobar")), 0xbf9cf968);
});
