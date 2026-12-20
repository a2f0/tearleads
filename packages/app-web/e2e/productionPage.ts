import type { Page } from "@playwright/test";
import { expect } from "./appTest";

export const PAGE_CORE = /\/tearleads-core-[a-z0-9]+\.wasm$/;

export function menuButton(page: Page) {
  return page.getByRole("button", { name: "Menu", exact: true }).first();
}

export function waitForServiceWorker(page: Page) {
  return page.waitForFunction(
    () => navigator.serviceWorker.controller !== null,
  );
}

/** The file that the page's own index.html names. */
export async function pageCorePath(page: Page): Promise<string> {
  const href = await page
    .locator("link[rel=preload][as=fetch]")
    .getAttribute("href");
  expect(href).toMatch(PAGE_CORE);
  return href ?? "";
}

/** The engines that run in a page's workers. */
export function enginePaths(page: Page): string[] {
  const paths = page.workers().map((worker) => new URL(worker.url()).pathname);
  return [...new Set(paths.filter((path) => path.startsWith("/engine/")))];
}
