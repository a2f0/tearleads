import type { Locator, Page } from "@playwright/test";
import { expect } from "../appTest";
import { settleAnimations } from "../domMeasure";
import {
  appWindow,
  openFromFooterMenu,
  openWindowedDesktop,
} from "../windowedDesktop";

/** Where a spec opens Search: the phone or tablet shell, or a window. */
export type SearchHost = "phone" | "tablet" | "window";

export const SEARCH_VIEWPORTS: Record<
  SearchHost,
  { height: number; width: number }
> = {
  phone: { height: 844, width: 390 },
  tablet: { height: 900, width: 1280 },
  window: { height: 900, width: 1280 },
};

export async function openSearch(
  page: Page,
  host: SearchHost,
): Promise<Locator> {
  await page.setViewportSize(SEARCH_VIEWPORTS[host]);
  let scope: Locator;
  if (host === "window") {
    await openWindowedDesktop(page);
    await openFromFooterMenu(page, "Search");
    scope = appWindow(page, "Search");
  } else {
    await page.goto("/app/search");
    scope = page.locator(".routed-pane-main");
  }

  // SearchRouteBoundary keys SearchContent on domainScope.id, which rotates
  // once when SQLite finishes booting on a cold load. Wait until containers
  // hydrate under the booted scope so typing cannot race that remount. A phone
  // keeps the folder scope behind its filters button, which the remount closes
  // again, so look there until the scope is ready and then put it away.
  const currentFolder = scope.getByRole("button", {
    name: /^Current folder \(/,
  });
  if (host === "phone") {
    const filters = scope.getByRole("button", { name: "Search filters" });
    // An assertion, not the attribute read below, answers a fresh profile's
    // onboarding prompts (see appTest.ts).
    await expect(filters).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      if ((await filters.getAttribute("aria-expanded")) !== "true") {
        await filters.click();
      }
      await expect(currentFolder).toBeEnabled({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await filters.click();
    await expect(currentFolder).toHaveCount(0);
  } else {
    await expect(currentFolder).toBeEnabled({ timeout: 30_000 });
  }
  await expect(
    scope.getByRole("heading", { name: "Search workspace" }),
  ).toBeVisible({ timeout: 30_000 });
  await settleAnimations(page);
  return scope;
}
