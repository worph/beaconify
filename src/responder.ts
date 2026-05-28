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

export interface ResponderOptions {
  name: string;
  description: string;
  port: number;
  path: string;
  listenPort: number;
  getTools: () => McpTool[];
}

export function createDiscoveryResponder(opts: ResponderOptions): dgram.Socket {
  const buildManifest = (): string => {
    const payload: Record<string, unknown> = {
      type: "announce",
      name: opts.name,
      description: opts.description,
      tools: opts.getTools(),
      port: opts.port,
    };
    // Only emit `path` when non-default — Beacon defaults to /mcp.
    if (opts.path && opts.path !== "/mcp") payload.path = opts.path;
    return JSON.stringify(payload);
  };

  const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

  socket.on("message", (data, rinfo) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === "discovery") {
        const manifest = buildManifest();
        const toolCount = opts.getTools().length;
        console.log(
          `Discovery request from ${rinfo.address}:${rinfo.port}, announcing (${toolCount} tools)`,
        );
        socket.send(manifest, rinfo.port, rinfo.address);
      }
    } catch {
      /* ignore malformed messages */
    }
  });

  socket.on("error", (err) => {
    console.error("Announce socket error:", err.message);
  });

  socket.bind(opts.listenPort, "0.0.0.0", () => {
    try {
      socket.addMembership("239.255.99.1");
    } catch (err) {
      console.warn("Failed to join multicast group (continuing):", err);
    }
    console.log(
      `Discovery responder listening on UDP :${opts.listenPort} (multicast 239.255.99.1) for ${opts.name}`,
    );
  });

  return socket;
}
