import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";

/*
 * An open document's header carries what a folder's does: a search box (the
 * document's Find) directly before the document's menu. On a desktop both sit
 * on the title's row; on a phone they take a row of their own under it.
 */

const NOTE_TEXT = "Zebra migration plan, zebra crossing";

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected a rendered box.");
  }
  return box;
}

async function openNewNote(page: Page): Promise<Locator> {
  await page
    .getByRole("button", { name: "New Document" })
    .first()
    .click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Note", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Notes editor" });
  await expect(editor).toBeEditable({ timeout: 30_000 });
  await editor.pressSequentially(NOTE_TEXT);
  return editor;
}

for (const width of [1280, 390]) {
  test(`the document header finds in place beside the document menu at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/app/explorer");
    await openNewNote(page);

    const header = page.locator(".explorer-document-header");
    const find = header.getByRole("searchbox", { name: "Find text" });
    const menu = header.getByRole("button", { name: /^Document actions: / });
    await expect(find).toBeVisible({ timeout: 30_000 });
    // The header box stands in for the toolbar's Find toggle.
    await expect(page.getByRole("button", { name: "Find" })).toHaveCount(0);

    const findBox = await boxOf(header.locator(".document-find-field"));
    const menuBox = await boxOf(menu);
    const titleBox = await boxOf(header.locator(".mini-app-header-copy"));
    // Right-aligned: the box ends just before the menu on one centre line.
    expect(findBox.x + findBox.width).toBeLessThanOrEqual(menuBox.x);
    expect(menuBox.x - (findBox.x + findBox.width)).toBeLessThan(16);
    expect(
      Math.abs(
        findBox.y + findBox.height / 2 - (menuBox.y + menuBox.height / 2),
      ),
    ).toBeLessThan(4);
    if (width === 1280) {
      expect(findBox.x).toBeGreaterThan(titleBox.x + titleBox.width);
    } else {
      expect(findBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
    }

    await find.click();
    await find.fill("zebra");
    await expect(header.getByText("1 of 2")).toBeVisible();
    await find.press("Enter");
    await expect(header.getByText("2 of 2")).toBeVisible();
    await find.press("Escape");
    await expect(find).toHaveValue("");
    await expect(header.getByText("2 of 2")).toHaveCount(0);

    // The same menu as the document's row in its folder.
    await menu.click();
    await expect(
      page.getByRole("button", { name: "Move to Trash" }),
    ).toBeVisible();
  });
}
