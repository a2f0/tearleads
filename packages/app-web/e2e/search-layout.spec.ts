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
  if (host === "window") {
    await openWindowedDesktop(page);
    await page.locator(".pane-footer-menu-button").first().click();
    await page
      .locator(".menu")
      .getByRole("button", { name: "Search", exact: true })
      .click();
    const scope = page
      .locator(".pane:not(.pane-hidden)")
      .first()
      .getByRole("region", { name: "Search", exact: true });
    await expect(
      scope.getByRole("heading", { name: "Search local documents" }),
    ).toBeVisible({ timeout: 30_000 });
    await settleAnimations(page);
    return scope;
  }

  await page.goto("/app/search");
  const scope = page.locator(".routed-pane-main");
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
