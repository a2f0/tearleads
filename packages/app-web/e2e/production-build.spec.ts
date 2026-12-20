import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { cjkPdf, uploadAndOpenPdf } from "./pdfFixtures";
import { observeProductionSentry } from "./productionSentryAssertions";
import {
  createNextRelease,
  type ProductionSite,
  startProductionSite,
} from "./productionSite";

async function assertDemoLayout(page: Page): Promise<void> {
  const originalViewport = page.viewportSize();
  await expect(page.locator(".layout--demo-peer-split")).toBeVisible();
  // Both peers' trays are up, each with the runtime layout switch.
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

const PAGE_CORE = /\/tearleads-core-[a-z0-9]+\.wasm$/;

function menuButton(page: Page) {
  return page.getByRole("button", { name: "Menu", exact: true }).first();
}

function waitForServiceWorker(page: Page) {
  return page.waitForFunction(
    () => navigator.serviceWorker.controller !== null,
  );
}

/** The file that the page's own index.html names. */
async function pageCorePath(page: Page): Promise<string> {
  const href = await page
    .locator("link[rel=preload][as=fetch]")
    .getAttribute("href");
  expect(href).toMatch(PAGE_CORE);
  return href ?? "";
}

/** The engines that run in a page's workers. */
function enginePaths(page: Page): string[] {
  const paths = page.workers().map((worker) => new URL(worker.url()).pathname);
  return [...new Set(paths.filter((path) => path.startsWith("/engine/")))];
}

function testPageCoreDownload(site: () => ProductionSite): void {
  test("a failed page core download offers another try", async ({ page }) => {
    let attempts = 0;
    await page.route(PAGE_CORE, (route) => {
      attempts += 1;
      return route.abort();
    });
    await page.goto(site().origin);
    const alert = page.getByRole("alert");
    await expect(alert).toContainText(
      "Tearleads could not finish loading. Check your connection, then try again.",
      { timeout: 15_000 },
    );
    expect(attempts).toBeGreaterThan(3);

    await page.unroute(PAGE_CORE);
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(menuButton(page)).toBeVisible();
  });

  test("a slow page core download says so until the app starts", async ({
    page,
  }) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(PAGE_CORE, async (route) => {
      await held;
      await route.continue();
    });
    await page.clock.install();
    await page.goto(site().origin);
    const notice = page.locator(".startup-notice");
    await expect(notice).toHaveText("Loading Tearleads…");
    await page.clock.fastForward(15_000);
    await expect(notice).toContainText("Loading is taking longer than usual.");
    await expect(
      notice.getByRole("button", { name: "Try again" }),
    ).toBeVisible();

    release();
    await expect(menuButton(page)).toBeVisible();
    await expect(notice).toHaveCount(0);
  });

  test("the page core starts under a wrong content type", async ({ page }) => {
    await page.route(PAGE_CORE, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        contentType: "application/octet-stream",
        response,
      });
    });
    await page.goto(site().origin);
    await expect(menuButton(page)).toBeVisible();
  });
}

function testSilentServer(site: () => ProductionSite): void {
  test("the app starts while the server never answers", async ({ page }) => {
    await page.goto(site().origin);
    await expect(menuButton(page)).toBeVisible();
    await waitForServiceWorker(page);
    site().setSilent(true);
    try {
      await page.reload();
      await expect(menuButton(page)).toBeVisible();
    } finally {
      site().setSilent(false);
    }
  });
}

function testRelease(site: () => ProductionSite): void {
  test("an update starts offline and keeps the open page's files", async ({
    context,
    page,
  }) => {
    await page.goto(site().origin);
    await expect(menuButton(page)).toBeVisible();
    await waitForServiceWorker(page);
    const openPageCore = await pageCorePath(page);
    await expect.poll(() => enginePaths(page)).toHaveLength(1);
    const openEngine = enginePaths(page);

    const next = await createNextRelease(site().distDir);
    try {
      site().serve(next.distDir);
      const updated = await context.newPage();
      await updated.goto(site().origin);
      await expect(menuButton(updated)).toBeVisible();
      await updated.waitForFunction(async (cacheName) => {
        const registration = await navigator.serviceWorker.ready;
        return (
          registration.active?.state === "activated" &&
          !registration.installing &&
          !registration.waiting &&
          (await caches.has(cacheName))
        );
      }, next.cacheName);
      expect(await pageCorePath(updated)).not.toBe(openPageCore);

      // The server has only the new release, so the old file can come from
      // nowhere but the service worker.
      const fromServer = await page.request.get(site().origin + openPageCore);
      expect(fromServer.status()).toBe(404);
      const fromPage = await page.evaluate(
        async (path) => (await fetch(path, { cache: "reload" })).status,
        openPageCore,
      );
      expect(fromPage).toBe(200);

      // Neither page ever runs the engine of the other one's release.
      expect(enginePaths(page)).toEqual(openEngine);
      await page.close();
      await expect.poll(() => enginePaths(updated)).toEqual([next.enginePath]);

      await context.setOffline(true);
      await updated.reload();
      await expect(menuButton(updated)).toBeVisible();
      await expect.poll(() => enginePaths(updated)).toEqual([next.enginePath]);
    } finally {
      site().serve(site().distDir);
      await next.remove();
    }
  });
}

for (const variant of ["app", "demo"]) {
  test.describe(`production ${variant}`, () => {
    let site: ProductionSite;

    test.beforeAll(async () => {
      test.setTimeout(90_000);
      site = await startProductionSite(variant);
    });

    test.afterAll(() => site?.close());

    test("starts and reloads offline", async ({ context, page }) => {
      test.setTimeout(90_000);
      const html = await readFile(join(site.distDir, "index.html"), "utf8");
      const script = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
      expect(script).toBeDefined();
      const bundle = await readFile(join(site.distDir, script ?? ""), "utf8");
      // A missing production gate tree-shakes CT out of the emitted entry.
      expect(bundle).toContain("https://ct.a2f0.net/v1/clicks");
      expect(bundle).not.toContain("process.env.NODE_ENV");

      const pageErrors: string[] = [];
      const cspViolations = await observeCspViolations(page);
      const loroRequests: string[] = [];
      const pageCoreRequests: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("request", (request) => {
        if (request.url().includes("loro_wasm_bg.wasm")) {
          loroRequests.push(request.url());
        }
        if (PAGE_CORE.test(request.url())) pageCoreRequests.push(request.url());
      });

      const assertSentry = await observeProductionSentry(page);
      await page.goto(site.origin);
      if (variant === "demo") {
        await assertDemoLayout(page);
      }
      const menu = menuButton(page);
      await expect(menu).toBeVisible();
      // The script reuses the preload instead of downloading the file again.
      expect(pageCoreRequests).toHaveLength(1);
      await expect(page.locator('script[type="module"]')).toHaveAttribute(
        "src",
        /^\/[^/]+\.js$/,
      );
      await waitForServiceWorker(page);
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
    });

    if (variant === "app") {
      testPageCoreDownload(() => site);
      testRelease(() => site);
      testSilentServer(() => site);
    }
  });
}
