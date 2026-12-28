import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { switchToWindowedDesktop } from "./windowedDesktop";

/*
 * A date that Calendar shows from another document opens in the calendar's
 * place and is on its route. So it reopens from its link, and Back leads out of
 * it the way the reader came in.
 */
test.setTimeout(120_000);

const ITEM_PATH = /\/app\/calendar\/items\/[^/]+\/[^/]+\/\d{4}-\d{2}-\d{2}$/u;
const EXPIRES = /expires/iu;

/** Adds a passport that expires today, as the browser's own clock has it. */
async function addExpiringPassport(page: Page): Promise<void> {
  await page.goto("/app/explorer");
  await page
    .getByRole("button", { name: "New Document" })
    .click({ timeout: 60_000 });
  await page.getByRole("button", { exact: true, name: "Passport" }).click();
  const today = await page.evaluate(() => {
    const now = new Date();
    const pad = (part: number) => String(part).padStart(2, "0");
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  });
  await page.getByLabel("Passport full name").fill("Taylor Morgan");
  await page.getByLabel("Passport expiration date").fill(today);
  await page.getByLabel("Passport expiration date").blur();
}

function entry(scope: Locator | Page): Locator {
  return scope.getByRole("button", { name: EXPIRES }).first();
}

function openItem(scope: Locator | Page): Locator {
  return scope.getByRole("region", { name: EXPIRES });
}

test("an item opens beside the sidebar on a tablet, and reopens from its link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await addExpiringPassport(page);
  await page.goto("/app/calendar");
  await entry(page).click({ timeout: 60_000 });
  await expect(openItem(page)).toBeVisible();
  await expect(page).toHaveURL(ITEM_PATH);

  await expect(page.getByRole("dialog")).toHaveCount(0);
  const sidebar = await page.locator(".routed-pane-sidebar").boundingBox();
  const item = await openItem(page).boundingBox();
  if (!sidebar || !item) {
    throw new Error("Expected the sidebar beside the open item.");
  }
  expect(item.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);

  await page.reload();
  await expect(openItem(page)).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(ITEM_PATH);
  await page.goBack();
  await expect(entry(page)).toBeVisible();
  await expect(page).toHaveURL(/\/app\/calendar$/u);
});

test("on a phone, Back leads from an item to the calendar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await addExpiringPassport(page);
  await page.goto("/app/calendar");
  await page
    .getByRole("button", { exact: true, name: "Agenda" })
    .click({ timeout: 60_000 });
  await entry(page).click({ timeout: 60_000 });
  await expect(openItem(page)).toBeVisible();
  await page.getByRole("button", { exact: true, name: "Back" }).click();
  await expect(entry(page)).toBeInViewport();
  await expect(entry(page)).toBeFocused();
});

test("in a window, Back leads from an item to the calendar", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await addExpiringPassport(page);
  await switchToWindowedDesktop(page);
  await page.goto("/app/calendar");
  const calendar = page
    .locator(".pane:not(.pane-hidden)")
    .first()
    .getByRole("region", { exact: true, name: "Calendar" });
  await entry(calendar).click({ timeout: 60_000 });
  await expect(openItem(calendar)).toBeVisible();
  await calendar.getByRole("button", { exact: true, name: "Back" }).click();
  await expect(entry(calendar)).toBeVisible();
});

test("a link to an item that is not there shows the calendar", async ({
  page,
}) => {
  await page.goto("/app/calendar/items/none/event:none/2026-06-10");
  await expect(page.getByRole("button", { name: "Agenda" })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page).toHaveURL(/\/app\/calendar$/u);
});
