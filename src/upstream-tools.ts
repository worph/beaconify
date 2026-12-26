/**
 * Query the wrapped upstream MCP server over JSON-RPC for its tool catalog.
 *
 * Streamable HTTP MCP requires an `initialize` handshake before `tools/list`
 * can be called. Some servers also require the `notifications/initialized`
 * notification, and responses may come back as plain JSON or as a single-event
 * SSE stream depending on content negotiation — this client handles both.
 *
 * Ported from n8nmcp/src/upstream-tools.ts and generalised to take a parsed
 * URL plus a raw Authorization header value.
 */

import { readFileSync } from "node:fs";

// Client version sent in the MCP `initialize` handshake, read from
// package.json (one level above dist/) so it has a single source of truth.
const BEACONIFY_VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

const SESSION_CLOSE_TIMEOUT_MS = 2000;

export interface FetchToolsOptions {
  upstreamUrl: URL;
  authValue?: string;
  protocolVersion: string;
  timeoutMs?: number;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  [key: string]: unknown;
}

export async function fetchUpstreamTools(opts: FetchToolsOptions): Promise<McpTool[]> {
  const { upstreamUrl, authValue, protocolVersion, timeoutMs = 8000 } = opts;
  const url = upstreamUrl.toString();

  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (authValue) baseHeaders["authorization"] = authValue;

  let sessionId: string | undefined;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const initRes = await fetch(url, {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "beaconify", version: BEACONIFY_VERSION },
        },
      }),
      signal: ctrl.signal,
    });

    if (!initRes.ok) {
      throw new Error(`initialize returned HTTP ${initRes.status}`);
    }

    sessionId = initRes.headers.get("mcp-session-id") ?? undefined;
    // An empty or unparseable body is tolerated; an explicit error is not.
    throwOnJsonRpcError("initialize", parseJsonRpcBody(await initRes.text()));

    const sessionHeaders: Record<string, string> = { ...baseHeaders };
    if (sessionId) sessionHeaders["mcp-session-id"] = sessionId;

    // Some servers require the initialized notification before tool calls.
    // Fire-and-forget — errors here are non-fatal.
    try {
      const notifRes = await fetch(url, {
        method: "POST",
        headers: sessionHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
        signal: ctrl.signal,
      });
      await notifRes.text();
    } catch {
      /* ignore */
    }

    const listRes = await fetch(url, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      }),
      signal: ctrl.signal,
    });

    if (!listRes.ok) {
      throw new Error(`tools/list returned HTTP ${listRes.status}`);
    }

    return toolsFromListResponse(await listRes.text());
  } catch (err) {
    // A bare AbortError ("This operation was aborted") does not say it was our
    // timeout; make that explicit so operators can tell a hung upstream apart.
    if (ctrl.signal.aborted) {
      throw new Error(`upstream did not respond within ${timeoutMs} ms`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    // Not awaited: a slow DELETE must not delay the result. Never rejects.
    if (sessionId) void closeSession(url, sessionId, authValue);
  }
}

/**
 * Best-effort termination of an MCP session, so stateful upstreams do not
 * accumulate one per refresh. Failures are ignored: servers may answer 405
 * when they do not support client termination.
 */
async function closeSession(url: string, sessionId: string, authValue?: string): Promise<void> {
  // No content-type: some servers reject a JSON content-type with no body.
  const headers: Record<string, string> = { "mcp-session-id": sessionId };
  if (authValue) headers["authorization"] = authValue;
  try {
    const res = await fetch(url, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS),
    });
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: unknown;
};

/** Throw with the upstream's own message if the response is a JSON-RPC error. */
function throwOnJsonRpcError(method: string, parsed: JsonRpcResponse | null): void {
  const error = parsed?.error;
  if (!error) return;
  const msg =
    typeof error === "object" && "message" in error
      ? String(error.message ?? "")
      : JSON.stringify(error);
  throw new Error(`${method} JSON-RPC error: ${msg}`);
}

/**
 * Interpret a raw `tools/list` response body (JSON or SSE): throw on a
 * JSON-RPC error or a missing `result.tools`, otherwise return the tools.
 */
function toolsFromListResponse(rawBody: string): McpTool[] {
  const parsed = parseJsonRpcBody(rawBody);
  throwOnJsonRpcError("tools/list", parsed);

  const tools = (parsed?.result as { tools?: unknown } | undefined)?.tools;
  if (!Array.isArray(tools)) {
    throw new Error("tools/list response missing result.tools array");
  }

  return tools as McpTool[];
}

function parseJsonRpcBody(body: string): JsonRpcResponse | null {
  const trimmed = body.trim();
  if (!trimmed) return null;

  // Plain JSON response — the common case when the server doesn't stream.
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed) as JsonRpcResponse;
    } catch {
      /* fall through to SSE parsing */
    }
  }

  // SSE: lines beginning with `data:` carry the payload. A single response may
  // span multiple `data:` lines concatenated with newlines; we keep the last
  // parseable JSON object — that's the JSON-RPC response we care about.
  let lastParsed: JsonRpcResponse | null = null;
  let buffer = "";
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith("data:")) {
      buffer += line.slice(5).trimStart();
      continue;
    }
    if (line === "" && buffer) {
      try {
        lastParsed = JSON.parse(buffer) as JsonRpcResponse;
      } catch {
        /* ignore malformed event */
      }
      buffer = "";
    }
  }
  if (buffer) {
    try {
      lastParsed = JSON.parse(buffer) as JsonRpcResponse;
    } catch {
      /* ignore */
    }
  }
  return lastParsed;
}
