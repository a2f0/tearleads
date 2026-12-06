import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import packageJson from "../package.json" with { type: "json" };
import { expect, test } from "./appTest";
import { cjkPdf, uploadAndOpenPdf } from "./pdfFixtures";
import {
  observeProductionSentry,
  SENTRY_TEST_COMMIT,
  SENTRY_TEST_DSN,
  SENTRY_UPLOAD_TOKEN_SENTINEL,
} from "./productionSentryAssertions";

const appDir = fileURLToPath(new URL("../", import.meta.url));
const contentTypes: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

async function assertDemoLayout(page: Page): Promise<void> {
  const originalViewport = page.viewportSize();
  await expect(page.locator(".layout--demo-peer-split")).toBeVisible();
  // Both peers' trays are up, including the runtime layout switch.
  await expect(
    page.getByRole("button", { name: "Keyboard shortcuts" }),
  ).toHaveCount(2);
  const toRoutedButtons = page.getByRole("button", {
    name: "Switch to iPad / mobile layout",
  });
  await expect(toRoutedButtons).toHaveCount(2);
  // Each peer's pane opens its app maximized, filling the pane.
  const panes = page.locator(".pane:not(.pane-hidden)");
  await expect(panes).toHaveCount(2);
  for (const pane of await panes.all()) {
    await expect(pane.locator("section.window")).toHaveClass(
      /window--maximized/,
    );
  }

  // Runtime toggle switches both peers into side-by-side tablet panes with
  // bottom launchers, and back to windows without dropping either peer.
  await toRoutedButtons.first().click();
  await expect(
    page.locator(".layout--demo-peer-split.layout--routed"),
  ).toBeVisible();
  const routedPanes = page.locator(".routed-pane--tablet");
  await expect(routedPanes).toHaveCount(2);
  for (const pane of await routedPanes.all()) {
    await expect(pane).toHaveAttribute("data-launcher-placement", "bottom");
  }
  await expect(
    page.locator(".pane-left .routed-pane-taskbar-start"),
  ).toHaveText("Peer 1");
  await expect(
    page.locator(".pane-right .routed-pane-taskbar-start"),
  ).toHaveText("Peer 2");
  await page
    .getByRole("button", { name: "Switch to windowed layout" })
    .first()
    .click();
  await expect(page.locator(".layout--demo-peer-split")).toBeVisible();
  await expect(page.locator(".pane:not(.pane-hidden)")).toHaveCount(2);

  // Below 1024px the demo collapses to one routed peer at a time with a peer
  // switcher in the taskbar, then returns to the split when widened.
  await page.setViewportSize({ width: 900, height: 900 });
  await expect(page.locator(".layout--routed")).toBeVisible();
  await expect(page.locator(".layout--demo-peer-split")).toHaveCount(0);
  await expect(page.locator(".routed-pane.pane-left")).toBeVisible();
  await expect(page.locator(".routed-pane.pane-right")).toBeHidden();
  await page.getByRole("button", { name: "Peer 2" }).click();
  await expect(page.locator(".routed-pane.pane-right")).toBeVisible();
  await expect(page.locator(".routed-pane.pane-left")).toBeHidden();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator(".layout--demo-peer-split")).toBeVisible();
  if (originalViewport) {
    await page.setViewportSize(originalViewport);
  }
}

// Serve deployment output without Bun's development bundler, which selects a
// different Loro entrypoint and masks missing WASM assets. Also apply the exact
// production Content-Security-Policy from scripts/deployAppWeb.sh so inline
// scripts or blocked assets break this test instead of production.
async function readDeployCspHeader(): Promise<string> {
  const script = await readFile(
    join(appDir, "scripts", "deployAppWeb.sh"),
    "utf8",
  );
  const match = script.match(/^\s*Content-Security-Policy:\s*(.+)$/m);
  if (!match?.[1]) {
    throw new Error("Missing Content-Security-Policy in deployAppWeb.sh");
  }
  return match[1].trim();
}

function createProductionServer(cspHeader: string) {
  return createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    // Cloudflare Static Assets redirects this filename to its canonical URL.
    if (pathname === "/index.html") {
      response.writeHead(308, { Location: "/" });
      response.end();
      return;
    }
    const filename = pathname === "/" ? "index.html" : `.${pathname}`;
    void readFile(join(appDir, "dist", filename)).then(
      (bytes) => {
        response.writeHead(200, {
          "Content-Security-Policy": cspHeader,
          "Content-Type":
            contentTypes[extname(filename)] ?? "application/octet-stream",
          "Referrer-Policy": "strict-origin-when-cross-origin",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        response.end(bytes);
      },
      () => {
        response.writeHead(404);
        response.end();
      },
    );
  });
}

async function observeCspViolations(page: Page): Promise<string[]> {
  const violations: string[] = [];
  await page.exposeFunction(
    "__reportCspViolation",
    (
      directive: string,
      blockedUri: string,
      sourceFile: string,
      lineNumber: number,
      columnNumber: number,
    ) => {
      violations.push(
        `${directive}:${blockedUri}@${sourceFile}:${lineNumber}:${columnNumber}`,
      );
    },
  );
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      const report = (
        globalThis as {
          __reportCspViolation?: (
            d: string,
            u: string,
            s: string,
            l: number,
            c: number,
          ) => void;
        }
      ).__reportCspViolation;
      report?.(
        event.violatedDirective,
        event.blockedURI,
        event.sourceFile,
        event.lineNumber,
        event.columnNumber,
      );
    });
  });
  // Chromium logs worker-context CSP refusals to the page console even though
  // document `securitypolicyviolation` listeners do not receive them.
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) {
      violations.push(`console:${message.text()}`);
    }
  });
  return violations;
}

/** Verifies blob: media previews are permitted by the deployed media-src CSP. */
async function verifyBlobMediaAllowed(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const blob = new Blob([new Uint8Array(4)], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    const audio = document.createElement("audio");
    audio.src = url;
    document.body.append(audio);
    await new Promise((resolve) => setTimeout(resolve, 50));
    audio.remove();
    URL.revokeObjectURL(url);
  });
}

for (const variant of ["app", "demo"]) {
  test(`production ${variant} starts and reloads offline`, async ({
    context,
    page,
  }) => {
    test.setTimeout(90_000);
    const cspHeader = await readDeployCspHeader();
    const server = createProductionServer(cspHeader);

    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Static production server has no TCP address.");
      }
      const origin = `http://127.0.0.1:${address.port}`;
      // pree2e already builds the SDK. Avoid prebuild clearing its dist while
      // the other browser tests are using the development server.
      await promisify(execFile)("sh", ["-c", packageJson.scripts.build], {
        cwd: appDir,
        env: {
          ...process.env,
          BUN_PUBLIC_APP_VARIANT: variant,
          BUN_PUBLIC_SENTRY_DSN: SENTRY_TEST_DSN,
          BUN_PUBLIC_SENTRY_ENVIRONMENT: "staging",
          BUN_PUBLIC_SENTRY_COMMIT: SENTRY_TEST_COMMIT,
          SENTRY_AUTH_TOKEN: SENTRY_UPLOAD_TOKEN_SENTINEL,
          BUN_PUBLIC_API_BASE_URL: `${origin}/api`,
          BUN_PUBLIC_WS_URL: `${origin.replace("http:", "ws:")}/events`,
        },
      });

      const html = await readFile(join(appDir, "dist", "index.html"), "utf8");
      const script = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
      expect(script).toBeDefined();
      const bundle = await readFile(join(appDir, "dist", script ?? ""), "utf8");
      // A missing production gate tree-shakes CT out of the emitted entry.
      expect(bundle).toContain("https://ct.a2f0.net/v1/clicks");
      expect(bundle).not.toContain("process.env.NODE_ENV");

      const pageErrors: string[] = [];
      const cspViolations = await observeCspViolations(page);
      const loroRequests: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("request", (request) => {
        if (request.url().includes("loro_wasm_bg.wasm")) {
          loroRequests.push(request.url());
        }
      });

      const assertSentry = await observeProductionSentry(page);
      await page.goto(origin);
      if (variant === "demo") {
        await assertDemoLayout(page);
      }
      const menu = page
        .getByRole("button", { name: "Menu", exact: true })
        .first();
      await expect(menu).toBeVisible();
      await expect(page.locator('script[type="module"]')).toHaveAttribute(
        "src",
        /^\/[^/]+\.js$/,
      );
      await page.waitForFunction(
        () => navigator.serviceWorker.controller !== null,
      );
      if (variant === "app") await assertSentry();

      await context.setOffline(true);
      await page.reload();
      await expect(menu).toBeVisible();
      if (variant === "app") {
        const { preview } = await uploadAndOpenPdf(
          page,
          "offline-cjk.pdf",
          cjkPdf(),
          false,
        );
        await expect(preview.locator(".pdfViewer canvas")).toBeVisible();
        await expect(preview.locator(".textLayer")).toContainText("日");
        await verifyBlobMediaAllowed(page);
      }
      expect(pageErrors).toEqual([]);
      expect(cspViolations).toEqual([]);
      expect(loroRequests).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  });
}
