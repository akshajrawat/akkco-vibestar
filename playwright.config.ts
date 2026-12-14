import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "**/*.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // Each test launches the full Electron app plus its core process.
  workers: 1,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  outputDir: "out/e2e",
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
});
