import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["./tests/fixtures/redis-global-setup.ts"],
    pool: "forks",
    // INVARIANT: The soak audit measures retained heap after explicit collection.
    poolOptions: { forks: { execArgv: ["--expose-gc"] } },
  },
});
