import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 180_000,
    hookTimeout: 120_000,
    // Each file gets its own in-memory database; files run one at a time to keep memory low.
    fileParallelism: false,
    env: {
      // In-memory PGlite by default. Set TEST_DATABASE_URL to run the same tests against a real
      // Postgres through the production driver (the database is wiped between tests).
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "pglite://memory",
      AUTH_MODE: "dev",
      DEMO_MODE: "1",
      RUN_MODE: "inline",
      TICK_BUDGET_MS: "4000",
      ENCRYPTION_KEY: "test-only-key-not-a-secret",
    },
  },
});
