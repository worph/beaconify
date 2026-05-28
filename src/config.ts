/**
 * Env-only configuration. Built once at boot and frozen.
 * Process exits with a clear stderr message if a required var is missing
 * or BEACONIFY_UPSTREAM_URL doesn't parse.
 */

export interface Config {
  readonly name: string;
  readonly description: string;
  readonly upstreamUrl: URL;
  readonly authValue: string | undefined;
  readonly port: number;
  readonly path: string;
  readonly discoveryPort: number;
  readonly refreshIntervalMs: number;
  readonly initialDelayMs: number;
  readonly protocolVersion: string;
  readonly logLevel: "debug" | "info" | "warn" | "error";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const name = requireEnv(env, "BEACONIFY_NAME");
  const description = requireEnv(env, "BEACONIFY_DESCRIPTION");
  const upstreamRaw = requireEnv(env, "BEACONIFY_UPSTREAM_URL");

  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstreamRaw);
  } catch {
    fail(`BEACONIFY_UPSTREAM_URL is not a valid URL: ${upstreamRaw}`);
  }

  return Object.freeze({
    name,
    description,
    upstreamUrl,
    authValue: env.BEACONIFY_AUTH || undefined,
    port: positiveInt(env.BEACONIFY_PORT, 9099, "BEACONIFY_PORT"),
    path: env.BEACONIFY_PATH || "/mcp",
    discoveryPort: positiveInt(env.DISCOVERY_PORT, 9099, "DISCOVERY_PORT"),
    refreshIntervalMs: positiveInt(env.BEACONIFY_REFRESH_INTERVAL, 300, "BEACONIFY_REFRESH_INTERVAL") * 1000,
    initialDelayMs: nonNegativeInt(env.BEACONIFY_INITIAL_DELAY, 2, "BEACONIFY_INITIAL_DELAY") * 1000,
    protocolVersion: env.BEACONIFY_PROTOCOL_VERSION || "2024-11-05",
    logLevel: parseLogLevel(env.LOG_LEVEL),
  });
}

function requireEnv(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v || !v.trim()) fail(`${key} is required`);
  return v.trim();
}

function positiveInt(raw: string | undefined, fallback: number, key: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) fail(`${key} must be a positive integer, got: ${raw}`);
  return n;
}

function nonNegativeInt(raw: string | undefined, fallback: number, key: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) fail(`${key} must be a non-negative integer, got: ${raw}`);
  return n;
}

function parseLogLevel(raw: string | undefined): Config["logLevel"] {
  const v = (raw || "info").toLowerCase();
  if (v === "debug" || v === "info" || v === "warn" || v === "error") return v;
  fail(`LOG_LEVEL must be one of debug|info|warn|error, got: ${raw}`);
}

function fail(message: string): never {
  console.error(`[beaconify] config error: ${message}`);
  process.exit(1);
}
