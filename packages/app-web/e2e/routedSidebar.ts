import { expect, type Locator, type Page } from "@playwright/test";

/** On a tablet, `item` opened in the pane beside the sidebar, not over it. */
export async function expectBesideSidebar(
  page: Page,
  item: Locator,
): Promise<void> {
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const sidebar = await page.locator(".routed-pane-sidebar").boundingBox();
  const box = await item.boundingBox();
  if (!sidebar || !box) {
    throw new Error("Expected the sidebar beside the open item.");
  }
  expect(box.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
}

/** On a tablet, `item` is open beside the sidebar at `path`, as its link. */
export async function expectLinkedBesideSidebar(
  page: Page,
  item: Locator,
  path: RegExp,
): Promise<void> {
  await expect(item).toBeVisible();
  await expect(page).toHaveURL(path);
  await expectBesideSidebar(page, item);
  await page.reload();
  await expect(item).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(path);
}
