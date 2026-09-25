import { defineConfig } from "vitest/config";

/**
 * Checks against disposable servers, run by scripts/test-completion-live.sh
 * and never by `npm run test`.
 */
export default defineConfig({
  test: {
    include: ["tests/live/**/*.live.ts"],
    environment: "node",
    testTimeout: 120_000,
  },
});
