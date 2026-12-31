import { expect, type Locator, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import { openWindowedDesktop } from "../windowedDesktop";

/*
 * Opening Explorer on a folder puts focus in that folder's search box, so
 * typing searches at once: on a page load, from the app nav, and in a new
 * window. First launch finishes before each opening, since its prompts are
 * dialogs that rightly keep focus from the box.
 */

function folderSearch(scope: Page | Locator): Locator {
  return scope
    .locator(".explorer-detail--container .mini-app-header")
    .getByRole("searchbox", { name: "Search this folder" });
}

test.beforeEach(async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/app/explorer");
  await createFirstIdentity(page);
  await expect(folderSearch(page)).toBeVisible({ timeout: 30_000 });
});

test("Explorer opens with its folder search focused", async ({ page }) => {
  await page.goto("/app/explorer");
  await expect(folderSearch(page)).toBeFocused({ timeout: 30_000 });
});

// The nav link that opened Explorer keeps focus until the folder arrives; the
// search box takes it from there.
test("Explorer opened from the app nav focuses its folder search", async ({
  page,
}) => {
  await page.goto("/app/notes");
  await page.getByRole("button", { name: "Menu", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Apps" })
    .getByRole("link", { name: "Explorer", exact: true })
    .click();
  await expect(folderSearch(page)).toBeFocused({ timeout: 30_000 });
});

// A new window stays hidden until it is laid out, and a hidden field cannot
// take focus, so the box takes the focus the window is given once it shows.
test("an Explorer window opens with its folder search focused", async ({
  page,
}) => {
  await openWindowedDesktop(page);
  await page.locator(".pane-footer-menu-button").first().click();
  await page
    .locator(".menu")
    .getByRole("button", { name: "Explorer", exact: true })
    .click();
  const explorerWindow = page.locator(".window").first();
  await expect(explorerWindow).toBeVisible({ timeout: 30_000 });
  await expect(folderSearch(explorerWindow)).toBeFocused({ timeout: 30_000 });
});
