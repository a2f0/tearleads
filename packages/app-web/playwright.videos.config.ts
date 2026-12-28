import { defineConfig } from "@playwright/test";

const VIDEO_API_BASE_URL = "http://127.0.0.1:32003";
const VIDEO_APP_BASE_URL = "http://127.0.0.1:32103";

/**
 * Dedicated Playwright configuration for deterministic marketing video captures.
 * Kept separate from e2e (3100) and screenshots (32001/32100) so video capture
 * never contends with tests or the shared screenshot store.
 *
 * Run: bun run agent-tool videos capture --apply
 */
export default defineConfig({
  // Check capture ownership before tests, not when static tools import config.
  globalSetup: "./videos/sharedStore.ts",
  testDir: ".",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 600_000,
  reporter: [["list"]],
  use: {
    baseURL: VIDEO_APP_BASE_URL,
    locale: "en-US",
    timezoneId: "America/Los_Angeles",
  },
  projects: [
    {
      name: "seed-video",
      metadata: { screenshotApiBaseUrl: VIDEO_API_BASE_URL },
      testMatch: "screenshots/seed.setup.ts",
    },
    {
      name: "video-web",
      dependencies: ["seed-video"],
      metadata: { screenshotApiBaseUrl: VIDEO_API_BASE_URL },
      testMatch: "videos/capture.spec.ts",
      use: {
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 1,
        video: {
          mode: "on",
          size: { width: 1440, height: 900 },
        },
      },
    },
  ],
  webServer: [
    {
      command:
        "API_PORT=32003 API_DATABASE=memory BLOB_OBJECT_STORE=memory bun ../api/src/index.ts",
      url: VIDEO_API_BASE_URL,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    },
    {
      command:
        "APP_WEB_PORT=32103 BUN_PUBLIC_API_BASE_URL=http://127.0.0.1:32003 BUN_PUBLIC_APP_VARIANT=screenshot bun src/servers/e2eServer.ts",
      url: VIDEO_APP_BASE_URL,
      reuseExistingServer: false,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 120_000,
    },
  ],
});
