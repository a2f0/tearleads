import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { openWindowedDesktop } from "./windowedDesktop";

/*
 * Search renders a toolbar above its results or empty-state panel. Before any
 * search runs (and on a zero-match query), the empty state should fill the
 * space left below the toolbar without pushing the host scroll container past
 * its viewport into an empty scrollbar.
 */

type Host = "phone" | "tablet" | "window";

interface SearchEmptyStateLayout {
  readonly footerBottom: number | null;
  readonly footerTop: number | null;
  readonly panelBottom: number;
  readonly panelTop: number;
  readonly scrollerBottom: number;
  readonly scrollerClientHeight: number;
  readonly scrollerClientWidth: number;
  readonly scrollerScrollHeight: number;
  readonly scrollerScrollWidth: number;
  readonly searchPanelBottom: number;
  readonly searchPanelGap: number;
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
    const statusFooter = container.querySelector<HTMLElement>(
      ".search-status-footer",
    );
    if (!scroller || !searchPanel || !toolbar || !statePanel) {
      throw new Error(
        "Expected Search scroller, panel, toolbar, and empty state panel.",
      );
    }
    const scrollerBox = scroller.getBoundingClientRect();
    const searchPanelBox = searchPanel.getBoundingClientRect();
    const toolbarBox = toolbar.getBoundingClientRect();
    const panelBox = statePanel.getBoundingClientRect();
    const footerBox = statusFooter?.getBoundingClientRect() ?? null;
    const searchPanelGap =
      Number.parseFloat(getComputedStyle(searchPanel).rowGap) || 0;
    return {
      footerBottom: footerBox?.bottom ?? null,
      footerTop: footerBox?.top ?? null,
      panelBottom: panelBox.bottom,
      panelTop: panelBox.top,
      scrollerBottom: scrollerBox.bottom,
      scrollerClientHeight: scroller.clientHeight,
      scrollerClientWidth: scroller.clientWidth,
      scrollerScrollHeight: scroller.scrollHeight,
      scrollerScrollWidth: scroller.scrollWidth,
      searchPanelBottom: searchPanelBox.bottom,
      searchPanelGap,
      toolbarBottom: toolbarBox.bottom,
    };
  }, host === "window");
}

function expectEmptyStateFits(
  layout: SearchEmptyStateLayout,
  host: Host,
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
  // toolbar (above the bottom status footer when indexing or sync notices are
  // active) so its copy stays vertically centered in the open pane.
  if (layout.footerTop !== null && layout.footerBottom !== null) {
    expect(
      layout.panelBottom + layout.searchPanelGap,
      `${label} fills remaining pane above status footer`,
    ).toBeCloseTo(layout.footerTop, 0);
    expect(
      layout.footerBottom,
      `${label} status footer docks at bottom`,
    ).toBeCloseTo(
      host === "phone" ? layout.scrollerBottom : layout.searchPanelBottom,
      0,
    );
    expect(
      layout.footerBottom,
      `${label} status footer within scroller`,
    ).toBeLessThanOrEqual(layout.scrollerBottom + 0.5);
  } else {
    expect(layout.panelBottom, `${label} fills remaining pane`).toBeCloseTo(
      layout.searchPanelBottom,
      0,
    );
    expect(layout.panelBottom, `${label} within scroller`).toBeLessThanOrEqual(
      layout.scrollerBottom + 0.5,
    );
  }
}

for (const host of ["window", "tablet", "phone"] as const) {
  test(`Search empty states fit without an empty scrollbar in ${host} layout`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const scope = await openSearch(page, host);

    expectEmptyStateFits(
      await measureSearchEmptyState(scope, host),
      host,
      `${host} initial`,
    );

    const searchBox = scope.getByRole("searchbox", {
      name: "Search documents",
    });
    await searchBox.fill("nonexistent-document-query-xyz");
    await expect(
      scope.getByRole("heading", { name: "No matching documents" }),
    ).toBeVisible({ timeout: 30_000 });
    await settleAnimations(page);

    expectEmptyStateFits(
      await measureSearchEmptyState(scope, host),
      host,
      `${host} no-matches`,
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
  // Explorer-sized folder icon in the Folder column.
  await page
    .getByRole("button", { name: "Switch to large rows", exact: true })
    .click();
  await expect(tableFrame).toHaveAttribute("data-item-view", "large-rows");
  await expect
    .poll(async () => (await boxOf(firstRow)).height)
    .toBeCloseTo(96, 0);

  const thumbBox = await boxOf(firstRow.locator(".mini-app-item-thumb"));
  const largeGlyphBox = await boxOf(
    firstRow.locator(".mini-app-item-thumb > *").first(),
  );
  const copyBox = await boxOf(firstRow.locator(".search-result-copy"));
  const largeFolderGlyphBox = await boxOf(rowFolderGlyph);
  expect(thumbBox.width).toBeCloseTo(80, 0);
  expect(thumbBox.height).toBeCloseTo(80, 0);
  expect(largeGlyphBox.width).toBeCloseTo(thumbBox.width, 0);
  expect(centerY(copyBox)).toBeCloseTo(centerY(thumbBox), 0);
  expect(largeFolderGlyphBox.width).toBeCloseTo(explorerGlyphBox.width, 0);
  expect(largeFolderGlyphBox.height).toBeCloseTo(explorerGlyphBox.height, 0);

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
