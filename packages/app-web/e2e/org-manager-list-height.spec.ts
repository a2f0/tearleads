import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { SIGNED_IN_APP_URL } from "./signedInServer";
import { switchToWindowedDesktop } from "./windowedDesktop";

/*
 * Org Manager's full-view lists (Roster and Groups) and single-list detail
 * tabs (Group Members) use the vertical space their pane has left instead of
 * stopping at the stacked-table cap (`min(28rem, 70vh)`), so a tall screen
 * scrolls through its whole height without adding a second scrollbar on
 * `.org-manager-main`.
 */
test.use({ baseURL: SIGNED_IN_APP_URL });

type Host = "phone" | "tablet" | "window";

const VIEWPORT: Record<Host, { height: number; width: number }> = {
  phone: { height: 900, width: 390 },
  tablet: { height: 1000, width: 1280 },
  window: { height: 1000, width: 1280 },
};

/** Lets a window's or a pane's entrance finish, so boxes are final. */
async function settle(page: Page): Promise<void> {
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

async function openOrgManagerTable(
  page: Page,
  host: Host,
  route: "directory" | "groups",
  tableName: "Roster" | "Groups",
): Promise<Locator> {
  await page.goto(`/app/org-manager/${route}`);
  const scope =
    host === "window"
      ? page
          .locator(".pane:not(.pane-hidden)")
          .first()
          .getByRole("region", { name: "Org Manager", exact: true })
      : page.locator(".routed-pane-main");
  const table = scope.getByRole("table", { name: tableName, exact: true });
  await expect(table.locator("tbody tr").first()).toBeVisible({
    timeout: 60_000,
  });
  if (host === "window") {
    const maximize = scope.getByRole("button", {
      name: "Toggle maximize window",
      exact: true,
    });
    if (await maximize.isVisible()) {
      const box = await scope.boundingBox();
      if (box && box.height < 850) {
        await maximize.click();
      }
    }
  }
  await settle(page);
  return table;
}

interface ScrollLayout {
  readonly frameBottom: number;
  readonly frameClientHeight: number;
  readonly frameHeight: number;
  readonly frameScrollHeight: number;
  readonly mainBottom: number;
  readonly mainClientHeight: number;
  readonly mainHeight: number;
  readonly mainScrollHeight: number;
  readonly paneMainBottom: number | null;
}

async function measureTableScroll(
  table: Locator,
  extraSpacerHeight: number,
): Promise<ScrollLayout> {
  return table.evaluate((element, spacerHeight) => {
    const frame = element.closest<HTMLElement>(".mini-app-table-frame");
    const main = element.closest<HTMLElement>(".org-manager-main");
    const tbody = element.querySelector("tbody");
    if (!frame || !main || !tbody) {
      throw new Error("Expected a framed table inside .org-manager-main.");
    }

    const existing = tbody.querySelector("tr[data-e2e-height-probe]");
    existing?.remove();
    if (spacerHeight > 0) {
      const probe = document.createElement("tr");
      probe.setAttribute("data-e2e-height-probe", "true");
      probe.style.height = `${spacerHeight}px`;
      const cell = document.createElement("td");
      cell.colSpan = Math.max(1, element.querySelectorAll("thead th").length);
      probe.append(cell);
      tbody.append(probe);
    }

    const frameRect = frame.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    const paneMain = element.closest<HTMLElement>(".routed-pane-main");
    return {
      frameBottom: frameRect.bottom,
      frameClientHeight: frame.clientHeight,
      frameHeight: frameRect.height,
      frameScrollHeight: frame.scrollHeight,
      mainBottom: mainRect.bottom,
      mainClientHeight: main.clientHeight,
      mainHeight: mainRect.height,
      mainScrollHeight: main.scrollHeight,
      paneMainBottom: paneMain ? paneMain.getBoundingClientRect().bottom : null,
    };
  }, extraSpacerHeight);
}

for (const host of ["tablet", "phone", "window"] as const) {
  test(`roster and groups use the pane's full vertical space in ${host} layout`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(VIEWPORT[host]);
    if (host === "window") {
      await page.goto("/app/explorer");
      await expect(
        page.locator(".routed-pane-main tbody tr").first(),
      ).toBeVisible({ timeout: 60_000 });
      await switchToWindowedDesktop(page);
    }

    for (const { route, tableName } of [
      { route: "directory", tableName: "Roster" },
      { route: "groups", tableName: "Groups" },
    ] as const) {
      const table = await openOrgManagerTable(page, host, route, tableName);
      const label = `${route} (${host})`;

      // Overflow the table past the tall viewport so the scrollport is active.
      const fit = await measureTableScroll(table, 2_000);
      expect(fit.mainHeight, label).toBeGreaterThan(600);
      expect(fit.frameHeight, label).toBeCloseTo(fit.mainHeight, 0);
      expect(fit.frameScrollHeight, label).toBeGreaterThan(
        fit.frameClientHeight,
      );
      expect(fit.mainScrollHeight, label).toBeLessThanOrEqual(
        fit.mainClientHeight,
      );
      if (host === "phone" && fit.paneMainBottom !== null) {
        expect(fit.frameBottom, label).toBeCloseTo(fit.paneMainBottom, 0);
      }
    }
  });
}

test("group members stay compact when short, fill available space when tall, and keep a floor when cramped", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ height: 1000, width: 1280 });
  const groups = await openOrgManagerTable(page, "tablet", "groups", "Groups");
  await groups.getByRole("row", { name: /\bAdmins\b/u }).click();

  const members = page.getByRole("table", { name: "Members", exact: true });
  await expect(
    members.locator("tbody tr.org-manager-member-row").first(),
  ).toBeVisible({ timeout: 60_000 });
  await settle(page);

  // With one member, the inset table wraps its row instead of drawing an empty
  // full-height box.
  const compact = await measureTableScroll(members, 0);
  expect(compact.frameHeight).toBeLessThan(160);
  expect(compact.mainScrollHeight).toBeLessThanOrEqual(
    compact.mainClientHeight,
  );

  // When overflowing, it grows past the 28rem cap to the foot of the pane.
  const tall = await measureTableScroll(members, 2_000);
  expect(tall.frameHeight).toBeGreaterThan(550);
  expect(tall.frameBottom).toBeCloseTo(tall.mainBottom, 0);
  expect(tall.frameScrollHeight).toBeGreaterThan(tall.frameClientHeight);
  expect(tall.mainScrollHeight).toBeLessThanOrEqual(tall.mainClientHeight);

  // On a cramped phone height where header, tabs, and toolbar exceed the pane,
  // the table keeps a usable scroll height rather than collapsing.
  await page.setViewportSize({ height: 420, width: 390 });
  await settle(page);
  const cramped = await measureTableScroll(members, 2_000);
  expect(cramped.frameClientHeight).toBeGreaterThan(120);
  expect(cramped.frameScrollHeight).toBeGreaterThan(cramped.frameClientHeight);
});
