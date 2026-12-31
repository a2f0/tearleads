import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { switchToWindowedDesktop } from "../windowedDesktop";
import { openHeaderGetInfo } from "./explorerGetInfo";

/*
 * Get Info's Icon tab. Its grid of bundled icons scrolls on its own, and that
 * scroll area should take whatever height the panel has left below the search
 * box. It was capped at min(22rem, 52vh) instead, so a tall window still showed
 * four or five rows over a band of empty panel, and a short one pushed the grid
 * past the panel's end.
 *
 * Measured from what the browser draws: the grid's scrollport against the panel
 * that holds it, for Document Info and Container Info, as the routed pane and a
 * desktop window change height, down to a pane too short for the grid's floor.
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

// Document and Container Info render a transient "Loading..." status row above
// the tab panel until metadata loads; wait for it to clear before measuring the
// baseline height so a resize delta does not also absorb its disappearance.
async function waitForInfoLoaded(scope: Page | Locator): Promise<void> {
  await expect(
    scope.locator(".explorer-info").getByText("Loading...", { exact: true }),
  ).toHaveCount(0, {
    timeout: 30_000,
  });
}

const openDocumentIcon: Opener = async (scope) => {
  await scope.getByRole("button", { name: "New Document" }).first().click();
  await scope.getByRole("button", { name: "Blood Pressure" }).click();
  await openHeaderGetInfo(scope, "document");
  await scope.getByRole("tab", { name: "Icon", exact: true }).click();
  await waitForInfoLoaded(scope);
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
  await waitForInfoLoaded(scope);
};

async function measureIconTab(
  scope: Page | Locator,
): Promise<DrawnIconTab & { gridFloor: number; gridHeight: number }> {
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
      gridFloor: Number.parseFloat(getComputedStyle(viewport).minHeight),
      gridHeight: Math.round(box.height),
      gridScrolls: viewport.scrollHeight > viewport.clientHeight,
      panelScrolls: panel.scrollHeight > panel.clientHeight + 1,
    };
  });
}

/**
 * Waits for the grid to fill its panel above its floor (at the floor the panel
 * scrolls instead, and the height says nothing about the space it had left),
 * and for `settled` to accept its height, then returns that height. After a
 * resize the old layout still fills, so `settled` is what waits out the reflow.
 */
async function expectFilled(
  scope: Page | Locator,
  settled: (gridHeight: number) => boolean | Promise<boolean> = () => true,
): Promise<number> {
  let height = 0;
  await expect
    .poll(async () => {
      const { gridFloor, gridHeight, ...drawn } = await measureIconTab(scope);
      height = gridHeight;
      return {
        ...drawn,
        aboveFloor: gridHeight > gridFloor + 1,
        settled: await settled(gridHeight),
      };
    })
    .toEqual({ ...FILLED, aboveFloor: true, settled: true });
  return height;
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
    await expectFilled(page, (tall) => Math.abs(tall - short - 380) <= 1);

    // A pane too short for it keeps the grid at its two-row floor, and the
    // panel scrolls to reach it.
    await page.setViewportSize({ width: 1280, height: 400 });
    await expect
      .poll(async () => {
        const { gridFloor, gridHeight, gridScrolls, panelScrolls } =
          await measureIconTab(page);
        return {
          atFloor: Math.abs(gridHeight - gridFloor) <= 1,
          gridScrolls,
          panelScrolls,
        };
      })
      .toEqual({ atFloor: true, gridScrolls: true, panelScrolls: true });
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

// A desktop window: whatever height dragging its corner adds (the desktop
// clamps the window to its own edges) goes to the grid.
test("document info icon grid follows a resized window", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/");
  await switchToWindowedDesktop(page);
  const pane = page.locator(".pane:not(.pane-hidden)").first();
  const explorer = pane.getByRole("region", { name: "Explorer", exact: true });
  await expect(explorer).toBeVisible({ timeout: 30_000 });
  await openDocumentIcon(explorer);
  const before = await expectFilled(explorer);
  const windowBefore = (await explorer.boundingBox())?.height ?? 0;

  const handle = await explorer.locator(".window-resize--se").boundingBox();
  if (!handle) {
    throw new Error("Expected the Explorer window's resize handle to render.");
  }
  const x = handle.x + handle.width / 2;
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 120, { steps: 8 });
  await page.mouse.up();

  await expectFilled(explorer, async (after) => {
    const grown = ((await explorer.boundingBox())?.height ?? 0) - windowBefore;
    return grown > 40 && Math.abs(after - before - grown) <= 1;
  });
});
