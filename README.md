# Beaconify

A generic sidecar that makes any stock self-hosted MCP server discoverable by Beacon — without modifying or rebuilding the upstream image.

> One small container next to your MCP. It announces itself on UDP, forwards `/mcp` to the upstream over HTTP, and disappears when stopped. No Web UI, no config files, env vars only.

## Why

The current pattern for "beaconising" a self-hosted MCP (see `n8nmcp`, `browser-mcp`) is to fork the upstream image, add a Node wrapper, and supervise both processes in a single container. That works but means:

- A custom Dockerfile per MCP (forks the upstream)
- Image rebuilds on every upstream version bump
- The same ~300 lines of "announce + proxy + tools/list fetcher" duplicated per project

Beaconify factors out that ~300 lines into a single image. Each MCP stack becomes: **stock upstream image + beaconify sidecar**. New MCPs you adopt later are a compose-file change, not a fork.

## What it does (and what it doesn't)

Beaconify does:

- Listens for Beacon's UDP discovery packets and replies with a short hash ack (current Beacon, which then requests the full manifest when it needs it) or with the announce manifest itself (older Beacon). A tool catalog too large for one UDP datagram is announced without input schemas, or without tools if still too large; Beacon >= 1.0.20 then fetches `tools/list` over HTTP
- Periodically fetches `tools/list` from the upstream MCP via JSON-RPC (handles the `initialize` handshake, SSE/JSON content negotiation, retries on failure)
- Proxies `POST /mcp` (and the rest of the streamable-HTTP MCP surface) from its own HTTP port to the upstream MCP
- Optionally injects a fixed `Authorization` header on every forwarded request

Beaconify does **not**:

- Run a Web UI or write any config file
- Manage the upstream's lifecycle (supervisord, restarts, env-injection)
- Cache or rewrite MCP responses
- Authenticate inbound callers — same trust model as Beacon (local-only Docker network)

If your upstream needs runtime credential editing (n8n API keys, OAuth tokens entered by an end user), keep using a bespoke wrapper like `n8nmcp`. Beaconify is for MCPs whose configuration is fully expressed via env vars at compose time.

## Architecture

```
┌──────────────────┐                ┌───────────────────────────┐
│  Beacon          │                │   Your MCP stack          │
│  :9300/mcp/      │                │                           │
│                  │                │  ┌────────────────────┐   │
│                  │   UDP :9099    │  │ beaconify          │   │
│                  │ ◄────────────► │  │ (this image)       │   │
│                  │   announce     │  │  • UDP responder   │   │
│                  │                │  │  • /mcp proxy      │   │
│                  │  HTTP /mcp     │  │  • tools/list      │   │
│                  │ ─────────────► │  │    fetcher         │   │
│                  │                │  └─────────┬──────────┘   │
│                  │                │            │ HTTP /mcp    │
│                  │                │            ▼              │
│                  │                │  ┌────────────────────┐   │
│                  │                │  │ stock upstream     │   │
│                  │                │  │ MCP image          │   │
│                  │                │  │ (unchanged)        │   │
│                  │                │  └────────────────────┘   │
└──────────────────┘                │                           │
                                    │  on `mcp-net`             │
                                    └───────────────────────────┘
```

The two containers live in the same compose stack, on the shared `mcp-net` Docker network. Only beaconify joins `mcp-net` — the upstream can stay on the compose-default bridge if you don't want to expose it to the rest of the mesh.

## Quick start

Drop this next to your upstream MCP service in a compose file:

```yaml
services:
  my-mcp:                                     # stock upstream — DO NOT MODIFY
    image: ghcr.io/example/some-mcp:latest
    environment:
      MCP_MODE: http
      MCP_PORT: 3000
      # …whatever env vars the upstream wants

  beaconify:
    image: ghcr.io/worph/beaconify:latest
    environment:
      BEACONIFY_NAME: my-mcp
      BEACONIFY_DESCRIPTION: "What this MCP does, one sentence."
      BEACONIFY_UPSTREAM_URL: http://my-mcp:3000/mcp
    networks:
      - default
      - mcp-net
    restart: unless-stopped

networks:
  mcp-net:
    external: true
```

Bring it up:

```bash
docker network create mcp-net   # once per host
docker compose up -d
```

Beacon (running elsewhere on `mcp-net`) discovers the new server within one discovery cycle and its tools appear at `http://localhost:9300/mcp/`.

### Upgrading from an image that ran as root

The container now runs as the unprivileged `node` user (uid/gid `1000`) instead of root. Beaconify writes nothing to disk and needs no volume, so the compose files shown here need no change. Check two things if you customised yours:

- **Bind mounts:** if you mount a host directory such as `./data` into the container, give it to the new user before upgrading: `sudo chown -R 1000:1000 ./data`.
- **Ports below 1024:** if you set `BEACONIFY_PORT` or `DISCOVERY_PORT` below 1024, binding can fail with `EACCES`, notably with `network_mode: host`. Use a higher port; the default `9099` is unaffected.

## Configuration

All configuration is environment variables. There is no config file, no Web UI, no runtime mutation.

### Required

| Variable | Description |
|---|---|
| `BEACONIFY_NAME` | Server name announced to Beacon. Used for tool namespacing as `{name}__{tool}`. Stable identifier — changing it makes Beacon see a new server. |
| `BEACONIFY_DESCRIPTION` | One-line human description, shown in Beacon's `overview` meta-tool. |
| `BEACONIFY_UPSTREAM_URL` | Full URL of the upstream MCP endpoint, including path. Example: `http://my-mcp:3000/mcp`. Must be reachable from the beaconify container. |

### Optional

| Variable | Default | Description |
|---|---|---|
| `BEACONIFY_AUTH` | _(unset)_ | Value injected as the `Authorization` header on every forwarded request and every internal `tools/list` fetch. Example: `Bearer abc123` or `Basic dXNlcjpwYXNz`. |
| `BEACONIFY_PORT` | `9099` | HTTP (TCP) port the sidecar listens on. The announce manifest publishes this port to Beacon. Does not need to be exposed to the host — Beacon reaches it over `mcp-net` via the container hostname. `9099` is the Beacon convention (same number as UDP discovery, different protocol); change only if it collides with something already in the container. |
| `BEACONIFY_PATH` | `/mcp` | HTTP path the sidecar serves and announces. Beacon will call `http://<beaconify>:<port><path>`. |
| `DISCOVERY_PORT` | `9099` | UDP port for Beacon discovery. Standard Beacon convention — change only if you know why. |
| `BEACONIFY_REFRESH_INTERVAL` | `300` | Seconds between background `tools/list` refreshes against the upstream. Catches catalog changes (e.g. n8n-mcp's `search_nodes` cache warm-up) without a sidecar restart. |
| `BEACONIFY_INITIAL_DELAY` | `2` | Seconds to wait before the first `tools/list` attempt at boot. Gives the upstream container a moment to start. |
| `BEACONIFY_PROTOCOL_VERSION` | `2024-11-05` | MCP protocol version used in the `initialize` handshake when fetching `tools/list`. Bump this if your upstream requires a newer version. |

## How upstreams should be configured

Beaconify is intentionally stateless. Anything the upstream needs (API keys, base URLs, feature flags) must come from the upstream container's own environment, set at compose time:

```yaml
my-mcp:
  image: ghcr.io/example/some-mcp:latest
  environment:
    MCP_MODE: http
    MCP_PORT: 3000
    UPSTREAM_API_KEY: ${UPSTREAM_API_KEY}   # from .env
    UPSTREAM_BASE_URL: ${UPSTREAM_BASE_URL}
```

If the upstream needs a credential rotated, you change `.env` and `docker compose up -d` — same flow as any other twelve-factor container.

If your upstream **needs** a runtime UI for credential entry, beaconify isn't the right tool — write a bespoke wrapper instead (see `n8nmcp` for a reference).

## Auth pass-through

`BEACONIFY_AUTH`, if set, is added as the `Authorization` header to:

1. The internal `tools/list` JSON-RPC calls (so beaconify can read the upstream's tool catalog)
2. Every request proxied from Beacon to the upstream via `/mcp`

The sidecar does **not** advertise the auth value to Beacon. Beacon calls beaconify; beaconify calls the upstream with the header. The credential never leaves the sidecar's compose stack.

Beacon's announce manifest does support an `auth` field (so Beacon can call upstream MCPs directly with credentials). Beaconify deliberately doesn't use it — proxying keeps secrets local to the stack.

## Multiple MCPs

Each upstream gets its own beaconify sidecar. The sidecars are independent; they don't talk to each other. Pick a unique `BEACONIFY_NAME` per upstream — Beacon namespaces tools by that name.

```yaml
services:
  notes-mcp:
    image: example/notes-mcp:latest

  beaconify-notes:
    image: ghcr.io/worph/beaconify:latest
    environment:
      BEACONIFY_NAME: notes
      BEACONIFY_DESCRIPTION: "Note-taking MCP"
      BEACONIFY_UPSTREAM_URL: http://notes-mcp:3000/mcp
    networks: [default, mcp-net]

  tasks-mcp:
    image: example/tasks-mcp:latest

  beaconify-tasks:
    image: ghcr.io/worph/beaconify:latest
    environment:
      BEACONIFY_NAME: tasks
      BEACONIFY_DESCRIPTION: "Task list MCP"
      BEACONIFY_UPSTREAM_URL: http://tasks-mcp:3000/mcp
    networks: [default, mcp-net]

networks:
  mcp-net:
    external: true
```

Two sidecars, two announcements, four tools (say) all surface through Beacon's single endpoint.

## Health & debugging

| Endpoint | What it tells you |
|---|---|
| `GET http://<sidecar>:9099/healthz` | `200 OK` once the sidecar is running. Does not gate on upstream health. |
| `GET http://<sidecar>:9099/api/status` | JSON: `{ name, upstreamUrl, upstreamHealthy, toolCount, lastRefreshAt, lastError }` |
| `GET http://<sidecar>:9099/api/tools` | The cached tool catalog as last fetched from the upstream |

These endpoints are convenience views for operators — they're not advertised to Beacon and not part of the MCP surface.

To watch what's happening:

```bash
docker compose logs -f beaconify
```

Common patterns in logs:
- `Upstream tools/list attempt 3 failed: …` — upstream is still starting up or unreachable; sidecar will keep retrying with backoff.
- `Discovery request from <ip>:<port>, acking|announcing (N tools)` — Beacon reached us, we replied. `acking` means a current Beacon got a hash ack and will ask for the manifest when it needs it; `announcing` means an older Beacon got the manifest itself. `N` counts the cached tools, even when the manifest had to be reduced to fit one datagram.
- `Fetched N tools from upstream MCP (attempt 1).` — catalog is fresh.

## When NOT to use beaconify

- **The upstream is a SaaS / hosted HTTP endpoint** (n8n cloud, hosted GitHub MCP). Use Beacon's built-in `/api/external` instead — it does exactly this without needing a container.
- **The upstream needs runtime config UI.** Write a custom wrapper (see `n8nmcp`). Beaconify intentionally has no UI surface.
- **You're writing a new MCP from scratch.** Just embed the Beacon SDK directly (`sdk/python` or `sdk/node`) — five lines, one less container.

## Project layout

```
beaconify/
├── src/
│   ├── index.ts            # Boot: load env, start responder + proxy + refresher
│   ├── config.ts           # Env-var parsing + validation
│   ├── responder.ts        # UDP discovery responder
│   ├── upstream-tools.ts   # JSON-RPC tools/list fetcher
│   ├── proxy.ts            # /mcp HTTP proxy
│   └── status.ts           # /healthz, /api/status, /api/tools
├── Dockerfile
├── docker-compose.example.yml
├── package.json
├── tsconfig.json
└── README.md
```

## License

MIT
