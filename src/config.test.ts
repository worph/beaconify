import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "./config.js";

const required = {
  BEACONIFY_NAME: "x",
  BEACONIFY_DESCRIPTION: "d",
  BEACONIFY_UPSTREAM_URL: "http://upstream:8080/mcp",
};

// Largest delay Node timers accept; anything above is clamped to 1 ms.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// loadConfig reports a bad value by calling process.exit(1); turn that into a throw.
function loadConfigOrThrow(
  env: NodeJS.ProcessEnv,
  onError: (message: string) => void = () => {},
): ReturnType<typeof loadConfig> {
  const originalExit = process.exit;
  const originalError = console.error;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit;
  console.error = onError;
  try {
    return loadConfig(env);
  } finally {
    process.exit = originalExit;
    console.error = originalError;
  }
}

test("loadConfig does not print the value of an invalid BEACONIFY_UPSTREAM_URL", () => {
  const errors: string[] = [];
  assert.throws(
    () =>
      loadConfigOrThrow(
        { ...required, BEACONIFY_UPSTREAM_URL: "http//my-mcp:3000/mcp?apiKey=DUMMYKEY" },
        (message) => errors.push(message),
      ),
    /process\.exit\(1\)/,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /BEACONIFY_UPSTREAM_URL is not a valid URL/);
  assert.doesNotMatch(errors[0]!, /DUMMYKEY/);
});

test("loadConfig rejects a BEACONIFY_REFRESH_INTERVAL that overflows setInterval", () => {
  assert.throws(
    () => loadConfigOrThrow({ ...required, BEACONIFY_REFRESH_INTERVAL: "2592000" }),
    /process\.exit\(1\)/,
  );
});

test("loadConfig rejects a BEACONIFY_INITIAL_DELAY that overflows setTimeout", () => {
  assert.throws(
    () => loadConfigOrThrow({ ...required, BEACONIFY_INITIAL_DELAY: "2592000" }),
    /process\.exit\(1\)/,
  );
});

test("loadConfig accepts the largest interval Node timers support", () => {
  const max = Math.floor(MAX_TIMER_DELAY_MS / 1000);
  const config = loadConfigOrThrow({
    ...required,
    BEACONIFY_REFRESH_INTERVAL: String(max),
    BEACONIFY_INITIAL_DELAY: String(max),
  });
  assert.equal(config.refreshIntervalMs, max * 1000);
  assert.equal(config.initialDelayMs, max * 1000);
  assert.ok(config.refreshIntervalMs <= MAX_TIMER_DELAY_MS);
});
