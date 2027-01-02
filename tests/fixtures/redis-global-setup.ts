import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { getFreePort, isRedisResponding } from "./redis-test-env.js";

const REDIS_SUITE_PATTERNS = ["e2e-resilience", "load-concurrency", "soak-memory-audit"];

function shouldStartSharedRedis(argv: readonly string[]): boolean {
  const explicitTargets = argv.filter((arg) => arg.includes(".test.") || arg.startsWith("tests/"));
  if (explicitTargets.length === 0) {
    return true;
  }
  return explicitTargets.some((target) =>
    REDIS_SUITE_PATTERNS.some((pattern) => target.includes(pattern)),
  );
}

/**
 * Vitest globalSetup provisioning a single shared ephemeral Redis container for integration suites.
 *
 * INVARIANT: Starting one shared container avoids 3-way parallel Docker container spawn/teardown
 * contention that causes 10s hook timeouts in e2e-resilience, load-concurrency, and soak-memory-audit.
 * Each test isolates its keys via unique testId/prefix namespaces.
 */
export async function setup(): Promise<() => Promise<void>> {
  if (!shouldStartSharedRedis(process.argv.slice(2))) {
    return async () => {};
  }

  const envUrl = process.env.REDIS_URL;
  if (envUrl && (await isRedisResponding(envUrl))) {
    return async () => {};
  }

  if (await isRedisResponding("redis://127.0.0.1:6379")) {
    return async () => {};
  }

  let containerName: string | undefined;
  try {
    const port = await getFreePort();
    containerName = `redis-vitest-${crypto.randomBytes(4).toString("hex")}`;
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        containerName,
        "-p",
        `127.0.0.1:${port}:6379`,
        "redis:7-alpine",
        "redis-server",
        "--save",
        "",
        "--appendonly",
        "no",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    const ephemeralUrl = `redis://127.0.0.1:${port}`;
    const startTime = Date.now();
    let ready = false;
    while (Date.now() - startTime < 10_000) {
      if (await isRedisResponding(ephemeralUrl, 500)) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    if (!ready) {
      execFileSync("docker", ["rm", "-f", containerName], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      return async () => {};
    }

    const previousRedisUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = ephemeralUrl;
    const activeContainer = containerName;

    return async () => {
      if (previousRedisUrl === undefined) {
        delete process.env.REDIS_URL;
      } else {
        process.env.REDIS_URL = previousRedisUrl;
      }
      try {
        execFileSync("docker", ["rm", "-f", activeContainer], {
          stdio: ["ignore", "ignore", "ignore"],
        });
      } catch {
        // Container may already be stopped/removed via --rm
      }
    };
  } catch {
    if (containerName) {
      try {
        execFileSync("docker", ["rm", "-f", containerName], {
          stdio: ["ignore", "ignore", "ignore"],
        });
      } catch {
        // Ignored
      }
    }
    // Docker unavailable; let setupRedisTestEnvironment() fall back to InMemoryRedisClient
    return async () => {};
  }
}
