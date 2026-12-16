/**
 * UDP discovery responder — answers Beacon's discovery probes with an announce
 * manifest. The manifest is rebuilt on every incoming request so the tool list
 * reflects the current cache, not a snapshot taken at boot (upstream may not
 * yet be ready when we start).
 *
 * Behaviour matches beacon/sdk/node/mcp-announce.js: bind 0.0.0.0:<listenPort>,
 * join multicast group 239.255.99.1, reply unicast to the requester.
 */
import * as dgram from "dgram";
import type { McpTool } from "./upstream-tools.js";

// Ack mode: when a discovery request carries `ack`, reply with 8 bytes —
// "BCNA" + the FNV-1a 32-bit hash of the manifest, big-endian — and send the
// manifest itself only when Beacon asks for it 1:1 with {"type":"manifest"}.
// Full manifests answered to a broadcast all land on Beacon at once and
// overflow its socket buffer; an ack never can. Requests without `ack` (an
// older Beacon) still get the full manifest. See beacon/sdk/node/mcp-announce.js.
const ACK_MAGIC = Buffer.from("BCNA");

// Multicast group Beacon sends discovery probes to. Must match the group used
// by beacon/sdk/node/mcp-announce.js.
const DISCOVERY_MULTICAST_GROUP = "239.255.99.1";

function fnv1a32(buf: Buffer): number {
  let h = 0x811c9dc5;
  for (const b of buf) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

function ackFor(manifest: string): Buffer {
  const ack = Buffer.alloc(8);
  ACK_MAGIC.copy(ack, 0);
  ack.writeUInt32BE(fnv1a32(Buffer.from(manifest)), 4);
  return ack;
}

export interface ResponderOptions {
  name: string;
  description: string;
  port: number;
  path: string;
  listenPort: number;
  getTools: () => McpTool[];
}

// A manifest travels in one UDP datagram, and an IPv4 datagram carries at most
// 65507 bytes of payload: past that, send() fails with EMSGSIZE and Beacon
// logs "No manifest … after 3 attempts" forever. Stay well under it.
// (mcp-uptime-kuma's 35 tools with full schemas come to ~74 KB.)
export const MAX_MANIFEST_BYTES = 60000;

/**
 * Builds the announce payload, shrinking it until it fits one datagram:
 * full tool definitions, then {name, description} only, then no tools.
 * Beacon (≥ 1.0.20) runs tools/list over HTTP for any server whose announced
 * tools lack inputSchema or are empty, so the shorter forms lose nothing.
 */
export function buildManifest(opts: Omit<ResponderOptions, "listenPort">): string {
  const base: Record<string, unknown> = {
    type: "announce",
    name: opts.name,
    description: opts.description,
    port: opts.port,
  };
  // Only emit `path` when non-default — Beacon defaults to /mcp.
  if (opts.path && opts.path !== "/mcp") base.path = opts.path;

  const tools = opts.getTools();
  const candidates = [
    tools,
    tools.map((t) => ({ name: t.name, description: t.description })),
    [],
  ];
  let manifest = "";
  for (const candidate of candidates) {
    manifest = JSON.stringify({ ...base, tools: candidate });
    if (Buffer.byteLength(manifest) <= MAX_MANIFEST_BYTES) return manifest;
  }
  return manifest;
}

export function createDiscoveryResponder(opts: ResponderOptions): dgram.Socket {

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

  socket.on("message", (data, rinfo) => {
    let msg: { type?: unknown; ack?: unknown } | null;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return; /* ignore malformed messages */
    }
    try {
      if (msg?.type === "manifest") {
        socket.send(buildManifest(opts), rinfo.port, rinfo.address, (err) => {
          if (err) console.error(`Manifest send to ${rinfo.address}:${rinfo.port} failed: ${err.message}`);
        });
      } else if (msg?.type === "discovery") {
        const manifest = buildManifest(opts);
        const toolCount = opts.getTools().length;
        console.log(
          `Discovery request from ${rinfo.address}:${rinfo.port}, ${msg.ack ? "acking" : "announcing"} (${toolCount} tools)`,
        );
        socket.send(msg.ack ? ackFor(manifest) : manifest, rinfo.port, rinfo.address);
      }
    } catch (err) {
      console.error(
        `Reply to ${rinfo.address}:${rinfo.port} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  // A bind failure (EADDRINUSE, EACCES, EADDRNOTAVAIL) arrives on this same
  // event and leaves the socket dead for good: exit so the container restarts
  // instead of serving HTTP while undiscoverable. Errors after 'listening'
  // (send-time failures) are only logged.
  let listening = false;
  socket.on("error", (err) => {
    if (!listening) {
      console.error(`Discovery responder failed to bind UDP :${opts.listenPort}: ${err.message}`);
      process.exit(1);
    }
    console.error("Announce socket error:", err.message);
  });

  socket.bind(opts.listenPort, "0.0.0.0", () => {
    listening = true;
    try {
      socket.addMembership(DISCOVERY_MULTICAST_GROUP);
    } catch (err) {
      console.warn("Failed to join multicast group (continuing):", err);
    }
    console.log(
      `Discovery responder listening on UDP :${opts.listenPort} (multicast ${DISCOVERY_MULTICAST_GROUP}) for ${opts.name}`,
    );
  });

  return socket;
}
