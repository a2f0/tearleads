import type { Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { switchToWindowedDesktop } from "../windowedDesktop";

/*
 * A billing warning takes a row at the top of the shell (Layout.css), owns the
 * top safe-area inset, and shifts the panes below it. Because a lapsed
 * organization cannot be raised on demand here, these tests add the banner's
 * markup to the shell and measure the rows the production CSS gives it.
 */

const SAFE_AREA_TOP = 30;

interface Row {
  readonly bottom: number;
  readonly height: number;
  readonly paddingTop: number;
  readonly top: number;
}

/** Adds a banner with `className` as the shell frame's first child. */
async function addBanner(page: Page, className: string): Promise<void> {
  await page.locator(".tearleads-frame.layout").evaluate((frame, name) => {
    const banner = document.createElement("div");
    banner.className = name;
    banner.textContent = name;
    frame.prepend(banner);
  }, className);
}

/** Measures each selector's box once no finite animation is running. */
async function measureRows(
  page: Page,
  selectors: readonly string[],
): Promise<Row[]> {
  return page.evaluate(async (wanted) => {
    await Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().endTime !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    );
    return wanted.map((selector) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`Missing ${selector}`);
      const box = element.getBoundingClientRect();
      return {
        bottom: box.bottom,
        height: box.height,
        paddingTop: Number.parseFloat(getComputedStyle(element).paddingTop),
        top: box.top,
      };
    });
  }, selectors);
}

async function expectBillingBannerRow(page: Page, paneSelector: string) {
  await addBanner(page, "billing-banner billing-banner--warning");
  const [withoutInset] = await measureRows(page, [".billing-banner"]);
  if (!withoutInset) throw new Error("Expected the billing warning's box.");

  await page.locator("html").evaluate((element, top) => {
    element.style.setProperty("--safe-area-top", `${top}px`);
  }, SAFE_AREA_TOP);

  const [billing, pane] = await measureRows(page, [
    ".billing-banner",
    paneSelector,
  ]);
  if (!billing || !pane) {
    throw new Error("Expected the billing warning and pane boxes.");
  }
  // The billing warning takes the top row and owns the safe-area inset, and
  // the panes start immediately below it.
  expect(billing.top).toBe(0);
  expect(billing.height).toBeGreaterThan(0);
  expect(billing.paddingTop).toBeCloseTo(
    withoutInset.paddingTop + SAFE_AREA_TOP,
    2,
  );
  expect(pane.top).toBeCloseTo(billing.bottom, 2);
}

test("a billing warning takes the top row with safe-area inset in the routed shell", async ({
  page,
}) => {
  await page.setViewportSize({ width: 599, height: 800 });
  await page.goto("/app/explorer");
  await expect(page.locator(".routed-pane")).toBeVisible({ timeout: 30_000 });

  await expectBillingBannerRow(page, ".routed-pane");
});

test("a billing warning takes the top row with safe-area inset on the desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await switchToWindowedDesktop(page);

  await expectBillingBannerRow(page, ".pane:not(.pane-hidden)");
});
