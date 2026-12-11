import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { openWindowedDesktop } from "./windowedDesktop";

/*
 * An open document's header carries what a folder's does: a search box (the
 * document's Find) directly before the document's menu. On a desktop both sit
 * on the title's row; on a phone, or in a window too narrow for them, they
 * take a row of their own under it.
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
    await expect(
      page.getByRole("button", { name: "Find", exact: true }),
    ).toHaveCount(0);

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

test("a narrow window gives the document's open Find a row of its own", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWindowedDesktop(page);
  await page.locator(".pane-footer-menu-button").first().click();
  await page
    .locator(".menu")
    .getByRole("button", { name: "Explorer", exact: true })
    .click();
  const window = page.locator(".window").first();
  await expect(window).toBeVisible({ timeout: 30_000 });
  await openNewNote(page);

  // Drag the window's corner in until the header is narrow.
  const header = window.locator(".explorer-document-header");
  const handle = await boxOf(window.locator(".window-resize--se"));
  const headerBefore = await boxOf(header);
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - (headerBefore.width - 420), y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await boxOf(header)).width).toBeLessThan(460);

  const find = header.getByRole("searchbox", { name: "Find text" });
  await find.fill("zebra");
  await expect(header.getByText("1 of 2")).toBeVisible();

  const headerBox = await boxOf(header);
  const titleBox = await boxOf(header.locator(".mini-app-header-copy"));
  const findBox = await boxOf(header.locator(".document-find-field"));
  for (const control of [
    header.getByRole("button", { name: "Close find" }),
    header.getByRole("button", { name: /^Document actions: / }),
  ]) {
    const box = await boxOf(control);
    expect(box.x + box.width).toBeLessThanOrEqual(
      headerBox.x + headerBox.width + 1,
    );
  }
  expect(findBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
  expect(titleBox.width).toBeGreaterThan(100);
});
