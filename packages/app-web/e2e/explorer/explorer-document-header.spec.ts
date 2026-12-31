import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { openWindowedDesktop } from "../windowedDesktop";

/*
 * An open document's header carries its Find controls directly before the
 * document's menu. On desktop and tablet that is an inline search box on the
 * title's row (wrapping onto its own row in a narrow window). On a phone
 * (compact routed tier) it collapses to a Find toggle button on the title's
 * single row, and the full Find bar opens above the document only while active.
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

async function openExplorerNoteAt(
  page: Page,
  viewport: { width: number; height: number },
): Promise<{ header: Locator; menu: Locator }> {
  await page.setViewportSize(viewport);
  await page.goto("/app/explorer");
  await openNewNote(page);
  const header = page.locator(".explorer-document-header");
  const menu = header.getByRole("button", { name: /^Document actions: / });
  return { header, menu };
}

function expectSameRowCenter(
  first: { height: number; y: number },
  second: { height: number; y: number },
): void {
  expect(
    Math.abs(first.y + first.height / 2 - (second.y + second.height / 2)),
  ).toBeLessThan(4);
}

async function expectZebraFindAndHeaderMenu(params: {
  countHost: Locator | Page;
  findInput: Locator;
  menu: Locator;
  page: Page;
}): Promise<void> {
  const { countHost, findInput, menu, page } = params;
  await findInput.fill("zebra");
  await expect(countHost.getByText("1 of 2")).toBeVisible();
  await findInput.press("Enter");
  await expect(countHost.getByText("2 of 2")).toBeVisible();
  await findInput.press("Escape");
  await menu.click();
  await expect(
    page.getByRole("button", { name: "Move to Trash" }),
  ).toBeVisible();
}

test("the document header finds in place beside the document menu at 1280px", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { header, menu } = await openExplorerNoteAt(page, {
    height: 900,
    width: 1280,
  });
  const find = header.getByRole("searchbox", { name: "Find text" });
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
  expectSameRowCenter(findBox, menuBox);
  expect(findBox.x).toBeGreaterThan(titleBox.x + titleBox.width);

  await find.click();
  await expectZebraFindAndHeaderMenu({
    countHost: header,
    findInput: find,
    menu,
    page,
  });
  await expect(find).toHaveValue("");
  await expect(header.getByText("2 of 2")).toHaveCount(0);
});

test("the compact mobile document header keeps Find as a toggle on the title row", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { header, menu } = await openExplorerNoteAt(page, {
    height: 844,
    width: 390,
  });
  const findToggle = header.getByRole("button", { name: "Find", exact: true });
  await expect(findToggle).toBeVisible({ timeout: 30_000 });
  await expect(findToggle).toHaveAttribute("aria-pressed", "false");
  // No persistent search box at rest and no duplicate app-bar Find button.
  await expect(page.getByRole("searchbox", { name: "Find text" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("button", { name: "Find", exact: true }),
  ).toHaveCount(1);

  const titleBox = await boxOf(header.locator(".mini-app-header-copy"));
  const toggleBox = await boxOf(findToggle);
  const menuBox = await boxOf(menu);
  // Title, Find toggle, and menu all stay on one single header row.
  expect(toggleBox.height).toBeGreaterThanOrEqual(44);
  expect(toggleBox.width).toBeGreaterThanOrEqual(44);
  expect(toggleBox.x).toBeGreaterThanOrEqual(titleBox.x + titleBox.width - 1);
  expect(toggleBox.x + toggleBox.width).toBeLessThanOrEqual(menuBox.x + 1);
  expectSameRowCenter(toggleBox, menuBox);
  expect(toggleBox.y).toBeLessThan(titleBox.y + titleBox.height);

  // Opening Find mounts the full-width bar above the note body; Escape clears it.
  await findToggle.click();
  await expect(findToggle).toHaveAttribute("aria-pressed", "true");
  const findInput = page.getByRole("searchbox", { name: "Find text" });
  await expect(findInput).toBeFocused();
  await expectZebraFindAndHeaderMenu({
    countHost: page,
    findInput,
    menu,
    page,
  });
  await expect(page.getByRole("searchbox", { name: "Find text" })).toHaveCount(
    0,
  );
  await expect(findToggle).toHaveAttribute("aria-pressed", "false");
});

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
