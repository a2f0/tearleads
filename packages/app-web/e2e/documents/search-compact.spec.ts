import type { Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { installTestVisualViewport } from "../testVisualViewport";
import { openSearch } from "./searchPage";

/*
 * On a phone, Search is typed into with the software keyboard up, which leaves
 * about 500px for the whole screen. The query keeps one line, its filters wait
 * behind a button, and no empty status bar is drawn, so the results get the
 * rest; the keyboard goes away once the reader turns to them.
 */

const NOTE_TITLE = "Phone search layout";
const PHONE_WIDTH = 390;
// What an iPhone's 336px keyboard leaves of its 844px screen.
const HEIGHT_ABOVE_KEYBOARD = 508;

async function createNote(page: Page): Promise<void> {
  await page.goto("/app/notes");
  await page
    .getByRole("button", { name: "New Note", exact: true })
    .first()
    .click({ timeout: 30_000 });
  const editor = page.getByRole("textbox", { name: "Notes editor" });
  await expect(editor).toBeEditable({ timeout: 30_000 });
  await editor.fill(NOTE_TITLE);
  // Wait for the debounced save to persist the title before leaving Notes.
  await expect(
    page.getByRole("button", { name: NOTE_TITLE, exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
}

/** How many whole and part rows fit between the sort header and the bottom. */
function countRowsThatFit(page: Page): Promise<number> {
  return page.locator(".search-item-table-wrap").evaluate((frame) => {
    const header = frame.querySelector("thead")?.getBoundingClientRect();
    const row = frame
      .querySelector("tbody .mini-app-table-row")
      ?.getBoundingClientRect();
    if (!header || !row) {
      throw new Error("Expected a results header and row.");
    }
    return (frame.getBoundingClientRect().bottom - header.bottom) / row.height;
  });
}

test("a phone gives the screen to search results, more so above its keyboard", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { setKeyboardHeight } = await installTestVisualViewport(page);
  await page.setViewportSize({ height: 900, width: 1280 });
  await createNote(page);

  const scope = await openSearch(page, "phone");
  const shell = page.locator(".routed-pane");
  const search = scope.getByRole("searchbox", { name: "Search documents" });
  const results = scope.getByRole("table", { name: "Search results" });
  await search.fill("phone search");
  await expect(results).toBeVisible({ timeout: 30_000 });
  await expect(results.getByText("1 match", { exact: true })).toBeVisible();
  await expect(page.locator(".routed-pane-statusbar")).toHaveCount(0);
  expect(await countRowsThatFit(page)).toBeGreaterThan(10);

  // The installed app's web view shrinks to the space above the keyboard, and
  // the shell is told the keyboard is up.
  await page.setViewportSize({
    height: HEIGHT_ABOVE_KEYBOARD,
    width: PHONE_WIDTH,
  });
  await setKeyboardHeight(336);
  await expect(shell).toHaveAttribute("data-keyboard", "open");
  expect(await countRowsThatFit(page)).toBeGreaterThan(5.5);

  // Its Search key keeps the results and lets the keyboard go.
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(search).not.toBeFocused();
  await expect(results).toBeVisible();

  // So does dragging the results, as a finger does.
  await search.focus();
  await expect(shell).toHaveAttribute("data-keyboard", "open");
  const box = await results.boundingBox();
  if (!box) {
    throw new Error("Expected rendered results.");
  }
  const touch = await page.context().newCDPSession(page);
  const x = box.x + box.width / 2;
  const y = box.y + box.height - 10;
  await touch.send("Input.dispatchTouchEvent", {
    touchPoints: [{ x, y }],
    type: "touchStart",
  });
  await touch.send("Input.dispatchTouchEvent", {
    touchPoints: [{ x, y: y - 60 }],
    type: "touchMove",
  });
  await touch.send("Input.dispatchTouchEvent", {
    touchPoints: [],
    type: "touchEnd",
  });
  await expect(search).not.toBeFocused();
});

test("phone search filters open on request and are summed up once hidden", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const scope = await openSearch(page, "phone");
  const filters = scope.getByRole("button", { name: "Search filters" });
  const summary = scope.locator(".search-filter-summary");
  await expect(summary).toHaveCount(0);

  await filters.click();
  const currentFolder = scope.getByRole("button", {
    name: /^Current folder \(/,
  });
  await currentFolder.click();
  await expect(currentFolder).toHaveAttribute("aria-pressed", "true");
  // Every control stays inside the screen, at a full touch target's height.
  const controls = scope.locator(".search-controls-row");
  for (const control of [
    scope.getByRole("button", { name: "All folders" }),
    currentFolder,
    scope.getByRole("combobox", { name: "Folder to search" }),
    scope.getByRole("combobox", { name: "Document type" }),
  ]) {
    const box = await control.boundingBox();
    const row = await controls.boundingBox();
    if (!box || !row) {
      throw new Error("Expected rendered filters.");
    }
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(row.x - 0.5);
    expect(box.x + box.width).toBeLessThanOrEqual(row.x + row.width + 0.5);
  }

  await filters.click();
  await expect(controls).toHaveCount(0);
  await expect(summary).toHaveText(/^In /);
});
