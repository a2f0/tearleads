import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { openWindowedDesktop } from "./windowedDesktop";

/*
 * Explorer searches the open folder from its header. The search box sits at
 * the header's trailing edge, directly before the folder menu and on the same
 * line as it, and its matches replace the folder's item list in place: typing
 * never leaves Explorer for the Search app, and opening a match opens the
 * document in Explorer.
 */

const NOTE_TEXT = "Zebra migration plan";

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected a rendered box.");
  }
  return box;
}

async function createNoteInOpenFolder(page: Page): Promise<void> {
  await page
    .getByRole("button", { name: "New Document" })
    .first()
    .click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Note", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Notes editor" });
  await expect(editor).toBeEditable({ timeout: 30_000 });
  await editor.pressSequentially(NOTE_TEXT);
}

function folderHeader(page: Page): Locator {
  return page.locator(".explorer-detail--container .mini-app-header");
}

for (const width of [1280, 390]) {
  test(`the folder header searches in place beside the folder menu at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/app/explorer");
    await createNoteInOpenFolder(page);

    // Back in the folder without a reload, so the debounced save still lands;
    // the note is listed under its title once it has.
    await page.goBack();
    const items = page.getByRole("table", { name: /^Items in / });
    await expect(items.getByText(NOTE_TEXT)).toBeVisible({ timeout: 30_000 });

    const header = folderHeader(page);
    const search = header.getByRole("searchbox", {
      name: "Search this folder",
    });
    const menu = header.getByRole("button", { name: /^Folder actions: / });
    const searchBox = await boxOf(header.locator(".explorer-folder-search"));
    const menuBox = await boxOf(menu);
    const headerBox = await boxOf(header);

    // Right-aligned: the box ends just before the menu, which ends the row.
    expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(menuBox.x);
    expect(menuBox.x - (searchBox.x + searchBox.width)).toBeLessThan(16);
    expect(
      headerBox.x + headerBox.width - (menuBox.x + menuBox.width),
    ).toBeLessThan(16);
    // One line: the box and the menu share a centre line.
    expect(
      Math.abs(
        searchBox.y + searchBox.height / 2 - (menuBox.y + menuBox.height / 2),
      ),
    ).toBeLessThan(4);

    await search.fill("zebra");
    const results = page.getByRole("table", { name: "Search results" });
    const match = results.getByRole("button", {
      name: new RegExp(`^${NOTE_TEXT}`, "u"),
    });
    await expect(match).toBeVisible({ timeout: 30_000 });
    await expect(items).toHaveCount(0);
    await expect(page).toHaveURL(/\/app\/explorer$/u);

    await match.click();
    await expect(
      page.getByRole("textbox", { name: "Notes editor" }),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL(/\/app\/explorer\/.*documents/u);
  });
}

function folderSearch(scope: Page | Locator): Locator {
  return scope.getByRole("searchbox", { name: "Search this folder" });
}

test("Explorer opens with its folder search focused", async ({ page }) => {
  await page.goto("/app/explorer");
  await expect(folderSearch(folderHeader(page))).toBeFocused({
    timeout: 30_000,
  });
});

// A new window stays hidden until it is laid out, and a hidden field cannot
// take focus, so the window's own focus-on-show must not win over the box.
test("an Explorer window opens with its folder search focused", async ({
  page,
}) => {
  await openWindowedDesktop(page);
  await page.locator(".pane-footer-menu-button").first().click();
  await page
    .locator(".menu")
    .getByRole("button", { name: "Explorer", exact: true })
    .click();
  const window = page.locator(".window").first();
  await expect(window).toBeVisible({ timeout: 30_000 });
  await expect(folderSearch(window)).toBeFocused({ timeout: 30_000 });
});
