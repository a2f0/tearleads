import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { switchToWindowedDesktop } from "./windowedDesktop";

/*
 * Get Info's Icon tab. Its grid of bundled icons scrolls on its own, and that
 * scroll area should take whatever height the panel has left below the search
 * box. It was capped at min(22rem, 52vh) instead, so a tall window still showed
 * four or five rows over a band of empty panel, and a short one pushed the grid
 * past the panel's end.
 *
 * Measured from what the browser draws: the grid's scrollport against the panel
 * that holds it, for Document Info and Container Info, as the routed pane and a
 * desktop window change height.
 */

const FOLDER_NAME = "Icon Layout Folder";

interface DrawnIconTab {
  /** Whether the grid's bottom edge meets the panel's content box. */
  fills: boolean;
  /** Whether the grid scrolls the catalog. */
  gridScrolls: boolean;
  /** Whether the panel around the grid scrolls; the grid should instead. */
  panelScrolls: boolean;
}

const FILLED: DrawnIconTab = {
  fills: true,
  gridScrolls: true,
  panelScrolls: false,
};

type Opener = (scope: Page | Locator) => Promise<void>;

const openDocumentIcon: Opener = async (scope) => {
  await scope.getByRole("button", { name: "New Document" }).first().click();
  await scope.getByRole("button", { name: "Blood Pressure" }).click();
  await scope.getByRole("button", { name: "Get Info" }).first().click();
  await scope.getByRole("tab", { name: "Icon", exact: true }).click();
};

// System folders such as Contacts keep their icon, so the picker needs a
// folder of the user's own. Creating one opens it; its row is in its parent.
async function createFolder(page: Page): Promise<void> {
  await page.goto("/app/explorer");
  const create = page.getByRole("button", {
    name: "Create Child Folder",
    exact: true,
  });
  await expect(create).toBeEnabled({ timeout: 30_000 });
  await create.click();
  const dialog = page.getByRole("dialog", { name: "Create Child Folder" });
  await dialog
    .getByRole("textbox", { name: "Container name" })
    .fill(FOLDER_NAME);
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(
    page.getByRole("button", { name: `Folder actions: ${FOLDER_NAME}` }),
  ).toBeVisible({ timeout: 30_000 });
  await page.goto("/app/explorer");
}

const openContainerIcon: Opener = async (scope) => {
  const rowAction = scope.getByRole("button", {
    name: `Actions for ${FOLDER_NAME}`,
  });
  await expect(rowAction).toBeVisible({ timeout: 30_000 });
  await rowAction.click();
  const page = "page" in scope ? scope.page() : scope;
  await page.getByText("Get Info", { exact: true }).first().click();
  await scope.getByRole("tab", { name: "Icon", exact: true }).click();
};

async function measureIconTab(
  scope: Page | Locator,
): Promise<DrawnIconTab & { gridHeight: number }> {
  const grid = scope.getByRole("group", { name: "Bundled icons" });
  await expect(grid.getByRole("button").first()).toBeVisible({
    timeout: 30_000,
  });
  return grid.evaluate((fieldset) => {
    const viewport = fieldset.closest(".bundled-icon-picker-viewport");
    const panel = fieldset.closest(".mini-app-panel--scroll");
    if (!(viewport && panel)) {
      throw new Error("Icon grid is not inside a scrolling panel");
    }
    const style = getComputedStyle(panel);
    const contentBottom =
      panel.getBoundingClientRect().top +
      Number.parseFloat(style.borderTopWidth) +
      panel.clientHeight -
      Number.parseFloat(style.paddingBottom);
    const box = viewport.getBoundingClientRect();
    return {
      fills: Math.abs(contentBottom - box.bottom) <= 1,
      gridHeight: Math.round(box.height),
      gridScrolls: viewport.scrollHeight > viewport.clientHeight,
      panelScrolls: panel.scrollHeight > panel.clientHeight + 1,
    };
  });
}

async function expectFilled(scope: Page | Locator): Promise<number> {
  await expect
    .poll(async () => {
      const { gridHeight: _gridHeight, ...drawn } = await measureIconTab(scope);
      return drawn;
    })
    .toEqual(FILLED);
  return (await measureIconTab(scope)).gridHeight;
}

for (const [subject, open] of [
  ["document", openDocumentIcon],
  ["container", openContainerIcon],
] as const) {
  test(`${subject} info icon grid follows the pane's height`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    if (subject === "container") {
      await createFolder(page);
    } else {
      await page.goto("/app/explorer");
    }
    await open(page);
    const short = await expectFilled(page);

    // Every pixel the pane gains goes to the grid.
    await page.setViewportSize({ width: 1280, height: 1100 });
    const tall = await expectFilled(page);
    expect(tall - short).toBe(380);
  });

  test(`${subject} info icon grid fills a phone screen`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    if (subject === "container") {
      await createFolder(page);
    } else {
      await page.goto("/app/explorer");
    }
    await open(page);

    await expectFilled(page);
  });
}

// A desktop window: resizing it by its corner resizes the grid with it.
test("document info icon grid follows a resized window", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await switchToWindowedDesktop(page);
  const pane = page.locator(".pane:not(.pane-hidden)").first();
  const explorer = pane.getByRole("region", { name: "Explorer", exact: true });
  await expect(explorer).toBeVisible({ timeout: 30_000 });
  await openDocumentIcon(explorer);
  const before = await expectFilled(explorer);

  const handle = await explorer.locator(".window-resize--se").boundingBox();
  if (!handle) {
    throw new Error("Expected the Explorer window's resize handle to render.");
  }
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 120, { steps: 8 });
  await page.mouse.up();

  const after = await expectFilled(explorer);
  expect(before - after).toBe(120);
});
