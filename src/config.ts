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
}

// Largest delay setTimeout/setInterval accept; Node clamps anything above to 1 ms.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const name = requireEnv(env, "BEACONIFY_NAME");
  const description = requireEnv(env, "BEACONIFY_DESCRIPTION");
  const upstreamRaw = requireEnv(env, "BEACONIFY_UPSTREAM_URL");

  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(upstreamRaw);
  } catch {
    // Don't echo the value: it can carry a credential and, unparsed, can't be redacted.
    fail("BEACONIFY_UPSTREAM_URL is not a valid URL (expected e.g. http://my-mcp:3000/mcp)");
  }

  return Object.freeze({
    name,
    description,
    upstreamUrl,
    authValue: env.BEACONIFY_AUTH || undefined,
    port: positiveInt(env.BEACONIFY_PORT, 9099, "BEACONIFY_PORT"),
    path: env.BEACONIFY_PATH || "/mcp",
    discoveryPort: positiveInt(env.DISCOVERY_PORT, 9099, "DISCOVERY_PORT"),
    refreshIntervalMs: secondsToTimerMs(
      positiveInt(env.BEACONIFY_REFRESH_INTERVAL, 300, "BEACONIFY_REFRESH_INTERVAL"),
      "BEACONIFY_REFRESH_INTERVAL",
    ),
    initialDelayMs: secondsToTimerMs(
      nonNegativeInt(env.BEACONIFY_INITIAL_DELAY, 2, "BEACONIFY_INITIAL_DELAY"),
      "BEACONIFY_INITIAL_DELAY",
    ),
    protocolVersion: env.BEACONIFY_PROTOCOL_VERSION || "2024-11-05",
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

function secondsToTimerMs(seconds: number, key: string): number {
  const ms = seconds * 1000;
  if (ms > MAX_TIMER_DELAY_MS) {
    fail(`${key} must be at most ${Math.floor(MAX_TIMER_DELAY_MS / 1000)} seconds, got: ${seconds}`);
  }
  return ms;
}

function fail(message: string): never {
  console.error(`[beaconify] config error: ${message}`);
  process.exit(1);
}
