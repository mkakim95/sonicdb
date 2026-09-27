import { defineConfig } from "vitest/config";

/**
 * Measurements, not tests: run by `npm run bench:completion`, never by
 * `npm run test`, and nothing in them asserts a wall-clock time.
 */
export default defineConfig({
  test: {
    include: ["tests/bench/**/*.measure.ts"],
    environment: "node",
    testTimeout: 600_000,
  },
});
