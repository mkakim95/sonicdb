import { defineConfig } from "@playwright/test";
// Serves the production build, not the dev server: Vite's dev server injects
// inline styles and scripts that the packaged app never loads.
export default defineConfig({
  testDir: "./tests/csp",
  fullyParallel: false,
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:4173",
    viewport: { width: 1200, height: 800 },
    trace: "retain-on-failure",
  },
  projects: [{ name: "webkit", use: { browserName: "webkit" } }],
  webServer: {
    command:
      "npm run build && npx vite preview --host 127.0.0.1 --port 4173 --strictPort",
    url: "http://127.0.0.1:4173",
    reuseExistingServer: !process.env.CI,
  },
});
