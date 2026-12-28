import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { DEMO_BOOTSTRAP_SYNC_TIMEOUT_MS } from "./demoServer";
import { cjkPdf, uploadAndOpenPdf } from "./pdfFixtures";
import { menuButton, PAGE_CORE, waitForServiceWorker } from "./productionPage";
import { observeProductionSentry } from "./productionSentryAssertions";
import { type ProductionSite, startProductionSite } from "./productionSite";
import { testReleaseUpdate } from "./releaseUpdateTests";
import { SIGNED_IN_API_URL } from "./signedInServer";

async function assertDemoLayout(page: Page): Promise<void> {
  const originalViewport = page.viewportSize();
  // The demo opens both peers in side-by-side tablet panes with bottom
  // launchers.
  const tabletSplit = page.locator(".layout--demo-peer-split.layout--routed");
  await expect(tabletSplit).toBeVisible();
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

  // Both peers' trays carry the runtime layout switch. It shows both peers in
  // windows, each app maximized to fill its pane, and back in tablet panes
  // without dropping either peer.
  const toWindowedButtons = page.getByRole("button", {
    name: "Switch to windowed layout",
  });
  await expect(toWindowedButtons).toHaveCount(2);
  await toWindowedButtons.first().click();
  await expect(tabletSplit).toHaveCount(0);
  await expect(page.locator(".layout--demo-peer-split")).toBeVisible();
  const panes = page.locator(".pane:not(.pane-hidden)");
  await expect(panes).toHaveCount(2);
  for (const pane of await panes.all()) {
    await expect(pane.locator("section.window")).toHaveClass(
      /window--maximized/,
    );
  }
  await page
    .getByRole("button", { name: "Switch to iPad / mobile layout" })
    .first()
    .click();
  await expect(tabletSplit).toBeVisible();
  await expect(routedPanes).toHaveCount(2);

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
  await expect(tabletSplit).toBeVisible();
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

function testDemoContinuitySeeding(site: () => ProductionSite): void {
  test("continuity seeding works when the engine worker comes from the service worker", async ({
    page,
  }) => {
    test.setTimeout(150_000 + DEMO_BOOTSTRAP_SYNC_TIMEOUT_MS);
    site().setApiOrigin(SIGNED_IN_API_URL);
    try {
      await page.goto(site().origin);
      const leftPane = page.locator(".pane-left");
      const rightPane = page.locator(".pane-right");
      await expect(leftPane).toBeVisible();
      await expect(rightPane).toBeVisible();
      await waitForServiceWorker(page);
      // Wait for both peers' initial registration and bootstrap sync to settle
      // before reloading so in-flight POSTs are not aborted mid-flight (see demo-reload).
      await Promise.all([
        expect(
          leftPane.getByRole("button", {
            exact: true,
            name: "All changes synced",
          }),
        ).toBeVisible({ timeout: DEMO_BOOTSTRAP_SYNC_TIMEOUT_MS }),
        expect(
          rightPane.getByRole("button", {
            exact: true,
            name: "All changes synced",
          }),
        ).toBeVisible({ timeout: DEMO_BOOTSTRAP_SYNC_TIMEOUT_MS }),
      ]);

      // Reload under the controlling service worker so /engine/*/engine-worker.js
      // is served from Cache Storage (whose cached Response.url has no #fragment).
      await page.reload();
      await expect(leftPane).toBeVisible();
      await waitForServiceWorker(page);

      await leftPane.getByRole("button", { exact: true, name: "Menu" }).click();
      await leftPane.getByRole("link", { name: "System Monitor" }).click();
      const seedTab = leftPane.getByRole("tab", { name: "Seed" });
      await expect(seedTab).toBeVisible({ timeout: 30_000 });
      await seedTab.click();

      const seedContinuityButton = leftPane.getByRole("button", {
        name: "Seed Continuity Dataset",
      });
      await expect(seedContinuityButton).toBeEnabled({ timeout: 30_000 });
      await seedContinuityButton.click();

      await expect(
        leftPane.getByText(/Seeded Continuity dataset/u),
      ).toBeVisible({ timeout: 45_000 });
      await expect(leftPane.getByText("Seeding failed")).toHaveCount(0);
    } finally {
      site().setApiOrigin(null);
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

    test("ships the engine file of its variant", async () => {
      const name = "tearleads_engine_wasm.wasm";
      const engines = join(site.distDir, "engine");
      const [release = "", ...others] = await readdir(engines);
      expect(others).toEqual([]);
      const shipped = await readFile(join(engines, release, name));
      const directory = variant === "demo" ? "engine-dev" : "engine";
      const built = await readFile(
        new URL(`../../core/pkg/${directory}/${name}`, import.meta.url),
      );
      expect(shipped.equals(built)).toBe(true);
    });

    test("starts and reloads offline", async ({ context, page }) => {
      test.setTimeout(90_000);
      const html = await readFile(join(site.distDir, "index.html"), "utf8");
      const script = html.match(
        /<script\b(?=[^>]*\btype="module")[^>]*\bsrc="([^"]+\.js)"/,
      )?.[1];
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
      testReleaseUpdate(() => site);
      testSilentServer(() => site);
    }
    if (variant === "demo") {
      testDemoContinuitySeeding(() => site);
    }
  });
}
