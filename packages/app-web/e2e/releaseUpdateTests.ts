import type { Page } from "@playwright/test";
import { expect, test } from "./appTest";
import {
  enginePaths,
  menuButton,
  pageCorePath,
  waitForServiceWorker,
} from "./productionPage";
import {
  createNextRelease,
  LOST_REQUEST_PATH,
  type ProductionSite,
} from "./productionSite";

/**
 * How long a tab may take to its engine if the request for it was lost: five
 * seconds until it asks again, and the start. Without the second request it is
 * 45 seconds.
 */
const ENGINE_AFTER_LOST_REQUEST_MS = 15_000;

/** Marks the page once another service worker has taken charge of it. */
async function observeServiceWorkerChange(page: Page): Promise<void> {
  await page.addInitScript(() => {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      document.documentElement.toggleAttribute("data-new-service-worker", true);
    });
  });
}

/** Waits until the page's service worker is the next release's. */
function waitForNextServiceWorker(page: Page) {
  return page.waitForFunction(
    () =>
      document.documentElement.hasAttribute("data-new-service-worker") &&
      navigator.serviceWorker.controller?.state === "activated",
  );
}

/** The page's first request for an engine goes where no answer ever comes. */
async function loseFirstEngineRequest(page: Page): Promise<void> {
  await page.addInitScript((lostPath) => {
    const BrowserWorker = Worker;
    let lost = false;
    globalThis.Worker = class extends BrowserWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        const loses = !lost && String(url).includes("/engine/");
        lost ||= loses;
        super(loses ? lostPath : url, options);
      }
    };
  }, LOST_REQUEST_PATH);
}

/** Opens the tab that holds the engine, and names that engine. */
async function openTabWithEngine(
  page: Page,
  site: ProductionSite,
): Promise<string[]> {
  await page.goto(site.origin);
  // The engine starts once there is an identity. The menu can show before the
  // prompts for one do, and only an assertion on a locator answers those, so
  // it is made again until the engine is there.
  await expect(async () => {
    await expect(menuButton(page)).toBeVisible();
    expect(enginePaths(page)).toHaveLength(1);
  }).toPass();
  await waitForServiceWorker(page);
  return enginePaths(page);
}

/**
 * Waits for the last request that a new identity makes here: this server refuses its
 * first sign-in. Chromium leaves the old service worker in charge, for longer than a
 * test may take, if a page sends a request through it just as the next one is ready.
 */
async function waitUntilQuiet(page: Page): Promise<void> {
  const answer = await page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/auth/challenge",
  );
  await answer.finished();
}

/** Waits for the page's engine, also if the page has to ask for it twice. */
async function expectEngine(page: Page, engine: string[]): Promise<void> {
  await expect
    .poll(() => enginePaths(page), { timeout: ENGINE_AFTER_LOST_REQUEST_MS })
    .toEqual(engine);
}

/** Has a later release on the server for as long as `run` takes. */
async function withNextRelease(
  site: ProductionSite,
  run: (next: Awaited<ReturnType<typeof createNextRelease>>) => Promise<void>,
): Promise<void> {
  const next = await createNextRelease(site.distDir);
  try {
    site.serve(next.distDir);
    await run(next);
  } finally {
    site.serve(site.distDir);
    await next.remove();
  }
}

export function testReleaseUpdate(site: () => ProductionSite): void {
  test("an update starts offline and keeps the open page's files", async ({
    context,
    page,
  }) => {
    const [openEngine] = await Promise.all([
      openTabWithEngine(page, site()),
      waitUntilQuiet(page),
    ]);
    const openPageCore = await pageCorePath(page);
    await withNextRelease(site(), async (next) => {
      const updated = await context.newPage();
      await observeServiceWorkerChange(updated);
      await updated.goto(site().origin);
      await expect(menuButton(updated)).toBeVisible();
      await waitForNextServiceWorker(updated);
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
      await expectEngine(updated, [next.enginePath]);

      await context.setOffline(true);
      await updated.reload();
      await expect(menuButton(updated)).toBeVisible();
      await expectEngine(updated, [next.enginePath]);
    });
  });

  test("a tab gets its engine when the old one closes during an update", async ({
    context,
    page,
  }) => {
    await openTabWithEngine(page, site());
    await withNextRelease(site(), async (next) => {
      const updated = await context.newPage();
      await updated.goto(site().origin);
      await expect(menuButton(updated)).toBeVisible();
      // Whichever service worker is in charge now, and whether it answers.
      await page.close();
      await expectEngine(updated, [next.enginePath]);
    });
  });

  test("a tab whose request for the engine is lost asks for it again", async ({
    context,
    page,
  }) => {
    const engine = await openTabWithEngine(page, site());
    const follower = await context.newPage();
    await loseFirstEngineRequest(follower);
    await follower.goto(site().origin);
    await expect(menuButton(follower)).toBeVisible();
    expect(enginePaths(follower)).toEqual([]);

    const lostBefore = site().lostRequests();
    await page.close();
    await expect.poll(() => site().lostRequests()).toBe(lostBefore + 1);
    await expectEngine(follower, engine);
  });
}
