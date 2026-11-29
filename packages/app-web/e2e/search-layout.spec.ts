import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { openWindowedDesktop } from "./windowedDesktop";

/*
 * Search renders a toolbar above its results or empty-state panel. Before any
 * search runs (and on a zero-match query), the empty state should fill the
 * space left below the toolbar without pushing the host scroll container past
 * its viewport into an empty scrollbar. Indexing and sync status ride in the
 * host's status bar below the scroller, which Search keeps claimed so status
 * coming and going never moves the empty state.
 */

type Host = "phone" | "tablet" | "window";

interface SearchEmptyStateLayout {
  readonly panelBottom: number;
  readonly panelTop: number;
  readonly scrollerBottom: number;
  readonly scrollerClientHeight: number;
  readonly scrollerClientWidth: number;
  readonly scrollerScrollHeight: number;
  readonly scrollerScrollWidth: number;
  readonly searchPanelBottom: number;
  readonly statusBarHeight: number;
  readonly statusBarTop: number;
  readonly toolbarBottom: number;
}

const VIEWPORTS: Record<Host, { height: number; width: number }> = {
  phone: { height: 844, width: 390 },
  tablet: { height: 900, width: 1280 },
  window: { height: 900, width: 1280 },
};

async function settleAnimations(page: Page): Promise<void> {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().endTime !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
}

async function openSearch(page: Page, host: Host): Promise<Locator> {
  await page.setViewportSize(VIEWPORTS[host]);
  let scope: Locator;
  if (host === "window") {
    await openWindowedDesktop(page);
    await page.locator(".pane-footer-menu-button").first().click();
    await page
      .locator(".menu")
      .getByRole("button", { name: "Search", exact: true })
      .click();
    scope = page
      .locator(".pane:not(.pane-hidden)")
      .first()
      .getByRole("region", { name: "Search", exact: true });
  } else {
    await page.goto("/app/search");
    scope = page.locator(".routed-pane-main");
  }

  // SearchRouteBoundary keys SearchContent on domainScope.id, which rotates
  // once when SQLite finishes booting on a cold load. Wait until containers
  // hydrate under the booted scope so typing cannot race that remount.
  await expect(
    scope.getByRole("button", { name: /^Current folder \(/ }),
  ).toBeEnabled({ timeout: 30_000 });
  await expect(
    scope.getByRole("heading", { name: "Search local documents" }),
  ).toBeVisible({ timeout: 30_000 });
  await settleAnimations(page);
  return scope;
}

function measureSearchEmptyState(
  scope: Locator,
  host: Host,
): Promise<SearchEmptyStateLayout> {
  return scope.evaluate((container, isWindow) => {
    const scroller = isWindow
      ? container.querySelector<HTMLElement>(".window-body-content-scroll")
      : container instanceof HTMLElement
        ? container
        : null;
    const searchPanel = container.querySelector<HTMLElement>(".search-panel");
    const toolbar = container.querySelector<HTMLElement>(".search-toolbar");
    const statePanel = container.querySelector<HTMLElement>(
      ".mini-app-state-panel",
    );
    // The window's bar sits inside its region; the routed shell's is a
    // sibling of the content pane.
    const statusBar = isWindow
      ? container.querySelector<HTMLElement>(".window-statusbar--shown")
      : (container.parentElement?.querySelector<HTMLElement>(
          ":scope > .routed-pane-statusbar",
        ) ?? null);
    if (!scroller || !searchPanel || !toolbar || !statePanel || !statusBar) {
      throw new Error(
        "Expected Search scroller, panel, toolbar, empty state, and status bar.",
      );
    }
    const scrollerBox = scroller.getBoundingClientRect();
    const searchPanelBox = searchPanel.getBoundingClientRect();
    const toolbarBox = toolbar.getBoundingClientRect();
    const panelBox = statePanel.getBoundingClientRect();
    const statusBarBox = statusBar.getBoundingClientRect();
    return {
      panelBottom: panelBox.bottom,
      panelTop: panelBox.top,
      scrollerBottom: scrollerBox.bottom,
      scrollerClientHeight: scroller.clientHeight,
      scrollerClientWidth: scroller.clientWidth,
      scrollerScrollHeight: scroller.scrollHeight,
      scrollerScrollWidth: scroller.scrollWidth,
      searchPanelBottom: searchPanelBox.bottom,
      statusBarHeight: statusBarBox.height,
      statusBarTop: statusBarBox.top,
      toolbarBottom: toolbarBox.bottom,
    };
  }, host === "window");
}

function expectEmptyStateFits(
  layout: SearchEmptyStateLayout,
  label: string,
): void {
  expect(
    layout.scrollerScrollHeight,
    `${label} vertical overflow`,
  ).toBeLessThanOrEqual(layout.scrollerClientHeight);
  expect(
    layout.scrollerScrollWidth,
    `${label} horizontal overflow`,
  ).toBeLessThanOrEqual(layout.scrollerClientWidth);
  expect(layout.panelTop, `${label} below toolbar`).toBeGreaterThanOrEqual(
    layout.toolbarBottom,
  );
  // The state panel still flex-grows to fill the remaining height below the
  // toolbar so its copy stays vertically centered in the open pane.
  expect(layout.panelBottom, `${label} fills remaining pane`).toBeCloseTo(
    layout.searchPanelBottom,
    0,
  );
  expect(layout.panelBottom, `${label} within scroller`).toBeLessThanOrEqual(
    layout.scrollerBottom + 0.5,
  );
  // The status bar is on screen whether or not indexing is running, below the
  // scroller rather than inside it.
  expect(layout.statusBarHeight, `${label} status bar shown`).toBeGreaterThan(
    0,
  );
  expect(
    layout.statusBarTop,
    `${label} status bar below scroller`,
  ).toBeGreaterThanOrEqual(layout.scrollerBottom - 0.5);
}

for (const host of ["window", "tablet", "phone"] as const) {
  test(`Search empty states fit without an empty scrollbar in ${host} layout`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const scope = await openSearch(page, host);

    const initial = await measureSearchEmptyState(scope, host);
    expectEmptyStateFits(initial, `${host} initial`);

    const searchBox = scope.getByRole("searchbox", {
      name: "Search documents",
    });
    await searchBox.fill("nonexistent-document-query-xyz");
    await expect(
      scope.getByRole("heading", { name: "No matching documents" }),
    ).toBeVisible({ timeout: 30_000 });
    await settleAnimations(page);

    const noMatches = await measureSearchEmptyState(scope, host);
    expectEmptyStateFits(noMatches, `${host} no-matches`);
    // Neither the bar nor the pane above it moved between the two states.
    expect(noMatches.statusBarTop, `${host} status bar holds`).toBeCloseTo(
      initial.statusBarTop,
      0,
    );
    expect(noMatches.scrollerBottom, `${host} pane holds`).toBeCloseTo(
      initial.scrollerBottom,
      0,
    );
  });
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected a rendered box.");
  }
  return box;
}

function centerY(box: { y: number; height: number }): number {
  return box.y + box.height / 2;
}

const PARITY_NOTE_TITLE = "Quarterly Icon Parity";

async function seedParityNoteAndMeasureExplorerIcon(page: Page) {
  await page.goto("/app/notes");
  await page
    .getByRole("button", { name: "New Note", exact: true })
    .click({ timeout: 30_000 });
  const editor = page.getByRole("textbox", { name: "Notes editor" });
  await editor.waitFor({ timeout: 30_000 });
  await editor.fill(
    `${PARITY_NOTE_TITLE}\nBody snippet for search layout check`,
  );
  // Wait for the debounced save to persist the title before leaving Notes.
  await expect(
    page.getByRole("button", { name: PARITY_NOTE_TITLE, exact: true }),
  ).toBeVisible({ timeout: 30_000 });

  await page.goto("/app/explorer");
  const explorerNoteRow = page.locator(".explorer-item-row-button", {
    hasText: PARITY_NOTE_TITLE,
  });
  await expect(explorerNoteRow).toBeVisible({ timeout: 30_000 });
  const explorerGlyph = explorerNoteRow.locator(".mini-app-item-icon").first();
  await expect(explorerGlyph).toBeVisible({ timeout: 30_000 });
  const explorerGlyphBox = await boxOf(explorerGlyph);
  expect(explorerGlyphBox.width).toBeGreaterThanOrEqual(24);
  return explorerGlyphBox;
}

test("Search results share Explorer icon sizes and vertically centered large rows across all three views", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize(VIEWPORTS.tablet);

  const explorerGlyphBox = await seedParityNoteAndMeasureExplorerIcon(page);

  // Search for the note and verify regular rows, large rows, and grid views.
  const scope = await openSearch(page, "tablet");
  const searchBox = scope.getByRole("searchbox", { name: "Search documents" });
  await searchBox.fill(PARITY_NOTE_TITLE);

  const tableFrame = page.locator(".search-item-table-wrap");
  const firstRow = tableFrame.locator("tbody tr.mini-app-table-row").first();
  await expect(firstRow).toBeVisible({ timeout: 30_000 });
  await expect(tableFrame).toHaveAttribute("data-item-view", "rows");

  // Folder is hidden by default; turn it on from the column menu.
  await expect(
    tableFrame.getByRole("columnheader", { name: "Folder", exact: true }),
  ).toHaveCount(0);
  await tableFrame
    .getByRole("button", { name: "Columns", exact: true })
    .click();
  await page.getByRole("checkbox", { name: "Folder Off", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(
    tableFrame.getByRole("columnheader", { name: "Folder", exact: true }),
  ).toBeVisible();

  const rowPrimary = firstRow.locator(".search-result-primary");
  const rowGlyph = firstRow.locator(
    ".search-result-visual .mini-app-item-icon",
  );
  const rowFolderGlyph = firstRow.locator(
    ".search-result-folder .mini-app-item-icon",
  );
  const rowGlyphBox = await boxOf(rowGlyph);
  const rowFolderGlyphBox = await boxOf(rowFolderGlyph);
  expect(rowGlyphBox.width).toBeCloseTo(explorerGlyphBox.width, 0);
  expect(rowGlyphBox.height).toBeCloseTo(explorerGlyphBox.height, 0);
  expect(rowFolderGlyphBox.width).toBeCloseTo(explorerGlyphBox.width, 0);
  expect(rowFolderGlyphBox.height).toBeCloseTo(explorerGlyphBox.height, 0);
  expect(centerY(rowGlyphBox)).toBeCloseTo(centerY(await boxOf(rowPrimary)), 0);

  // Switch to large rows: 80px leading icon, vertically centered copy, and
  // the same 80px square for the Folder column's icon.
  await page
    .getByRole("button", { name: "Switch to large rows", exact: true })
    .click();
  await expect(tableFrame).toHaveAttribute("data-item-view", "large-rows");
  await expect
    .poll(async () => (await boxOf(firstRow)).height)
    .toBeCloseTo(96, 0);

  const documentThumb = firstRow.locator(
    ".search-result-visual .mini-app-item-thumb",
  );
  const thumbBox = await boxOf(documentThumb);
  const largeGlyphBox = await boxOf(documentThumb.locator("> *").first());
  const copyBox = await boxOf(firstRow.locator(".search-result-copy"));
  const largeFolderGlyphBox = await boxOf(rowFolderGlyph);
  const folderPathBox = await boxOf(
    firstRow.locator(".search-result-folder-path"),
  );
  expect(thumbBox.width).toBeCloseTo(80, 0);
  expect(thumbBox.height).toBeCloseTo(80, 0);
  expect(largeGlyphBox.width).toBeCloseTo(thumbBox.width, 0);
  expect(centerY(copyBox)).toBeCloseTo(centerY(thumbBox), 0);
  expect(largeFolderGlyphBox.width).toBeCloseTo(thumbBox.width, 0);
  expect(largeFolderGlyphBox.height).toBeCloseTo(thumbBox.height, 0);
  expect(centerY(folderPathBox)).toBeCloseTo(centerY(largeFolderGlyphBox), 0);

  // Switch to grid: 4rem (64px in routed mode) square visual derived from the
  // shared grid token.
  await page
    .getByRole("button", { name: "Switch to grid view", exact: true })
    .click();
  const gridFrame = page.locator(".search-item-grid-frame");
  await expect(gridFrame).toHaveAttribute("data-item-view", "grid");
  const tileVisualBox = await boxOf(
    gridFrame.locator(".mini-app-item-tile-visual").first(),
  );
  const tileGlyphBox = await boxOf(
    gridFrame.locator(".mini-app-item-tile-visual > *").first(),
  );
  expect(tileVisualBox.width).toBeCloseTo(64, 0);
  expect(tileVisualBox.height).toBeCloseTo(64, 0);
  expect(tileGlyphBox.width).toBeCloseTo(tileVisualBox.width, 0);
});
