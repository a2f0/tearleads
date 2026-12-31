import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { settleAnimations } from "../documents/searchPage";
import { SIGNED_IN_APP_URL } from "../signedInServer";
import { openSignedInWindowedDesktop } from "../windowedDesktop";

/*
 * Org Manager's full-view lists (Roster and Groups) and single-list detail
 * tabs (Group Members, User Groups) use the vertical space their pane has left
 * instead of stopping at the stacked-table cap (`min(28rem, 70vh)`), so a tall
 * screen scrolls through its whole height without adding a second scrollbar on
 * `.org-manager-main`.
 */
test.use({ baseURL: SIGNED_IN_APP_URL });

type Host = "phone" | "tablet" | "window";

const VIEWPORT: Record<Host, { height: number; width: number }> = {
  phone: { height: 900, width: 390 },
  tablet: { height: 1000, width: 1280 },
  window: { height: 1000, width: 1280 },
};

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
  await settleAnimations(page);
  return table;
}

interface BoxScrollMetrics {
  readonly bottom: number;
  readonly clientHeight: number;
  readonly height: number;
  readonly scrollHeight: number;
}

interface ScrollLayout {
  readonly frame: BoxScrollMetrics;
  readonly main: BoxScrollMetrics;
  readonly paneMainBottom: number | null;
}

async function measureScrollFrame(
  target: Locator,
  extraSpacerHeight: number,
): Promise<ScrollLayout> {
  return target.evaluate((element, spacerHeight) => {
    const frame = element.closest<HTMLElement>(
      ".mini-app-table-frame, .mini-app-virtual-list-frame",
    );
    const main = element.closest<HTMLElement>(".org-manager-main");
    if (!frame || !main) {
      throw new Error("Expected a virtual scroll frame in .org-manager-main.");
    }

    const tbody = frame.querySelector("tbody");
    const list = frame.querySelector<HTMLElement>(".mini-app-virtual-list");
    frame.querySelector("[data-e2e-height-probe]")?.remove();
    if (spacerHeight > 0) {
      if (tbody) {
        const probe = document.createElement("tr");
        probe.setAttribute("data-e2e-height-probe", "true");
        probe.style.height = `${spacerHeight}px`;
        const cell = document.createElement("td");
        cell.colSpan = Math.max(1, frame.querySelectorAll("thead th").length);
        probe.append(cell);
        tbody.append(probe);
      } else if (list) {
        const probe = document.createElement("div");
        probe.setAttribute("data-e2e-height-probe", "true");
        probe.style.flex = "0 0 auto";
        probe.style.height = `${spacerHeight}px`;
        list.append(probe);
      } else {
        throw new Error("Expected a table body or virtual list to probe.");
      }
    }

    const readBox = (box: HTMLElement): BoxScrollMetrics => {
      const rect = box.getBoundingClientRect();
      return {
        bottom: rect.bottom,
        clientHeight: box.clientHeight,
        height: rect.height,
        scrollHeight: box.scrollHeight,
      };
    };
    const paneMain = frame.closest<HTMLElement>(".routed-pane-main");
    return {
      frame: readBox(frame),
      main: readBox(main),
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
      await openSignedInWindowedDesktop(page);
    }

    for (const { route, tableName } of [
      { route: "directory", tableName: "Roster" },
      { route: "groups", tableName: "Groups" },
    ] as const) {
      const table = await openOrgManagerTable(page, host, route, tableName);
      const label = `${route} (${host})`;

      // Overflow the table past the tall viewport so the scrollport is active.
      const fit = await measureScrollFrame(table, 2_000);
      expect(fit.main.height, label).toBeGreaterThan(600);
      expect(fit.frame.height, label).toBeCloseTo(fit.main.height, 0);
      expect(fit.frame.scrollHeight, label).toBeGreaterThan(
        fit.frame.clientHeight,
      );
      expect(fit.main.scrollHeight, label).toBeLessThanOrEqual(
        fit.main.clientHeight,
      );
      if (host === "phone" && fit.paneMainBottom !== null) {
        expect(fit.frame.bottom, label).toBeCloseTo(fit.paneMainBottom, 0);
      }
    }
  });
}

test("group members stay compact when short, fill available space when tall, and keep tabs and list uncrushed when cramped", async ({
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
  await settleAnimations(page);

  const tablist = page.getByRole("tablist");
  const uncrampedTabHeight = (await tablist.boundingBox())?.height ?? 0;
  expect(uncrampedTabHeight).toBeGreaterThanOrEqual(44);

  // With one member, the inset table wraps its row instead of drawing an empty
  // full-height box.
  const compact = await measureScrollFrame(members, 0);
  expect(compact.frame.height).toBeLessThan(160);
  expect(compact.main.scrollHeight).toBeLessThanOrEqual(
    compact.main.clientHeight,
  );

  // When overflowing, it grows past the 28rem cap to the foot of the pane.
  const tall = await measureScrollFrame(members, 2_000);
  expect(tall.frame.height).toBeGreaterThan(550);
  expect(tall.frame.bottom).toBeCloseTo(tall.main.bottom, 0);
  expect(tall.frame.scrollHeight).toBeGreaterThan(tall.frame.clientHeight);
  expect(tall.main.scrollHeight).toBeLessThanOrEqual(tall.main.clientHeight);

  // On a cramped phone height where header, tabs, and toolbar exceed the pane,
  // neither the tab strip nor the table collapses.
  await page.setViewportSize({ height: 280, width: 390 });
  await settleAnimations(page);
  const crampedTab = await tablist.evaluate((element) => ({
    clientHeight: element.clientHeight,
    height: element.getBoundingClientRect().height,
    scrollHeight: element.scrollHeight,
  }));
  expect(crampedTab.height).toBeGreaterThanOrEqual(uncrampedTabHeight - 1);
  expect(crampedTab.scrollHeight).toBeLessThanOrEqual(crampedTab.clientHeight);

  const cramped = await measureScrollFrame(members, 2_000);
  expect(cramped.frame.clientHeight).toBeGreaterThan(120);
  expect(cramped.frame.scrollHeight).toBeGreaterThan(
    cramped.frame.clientHeight,
  );
});

test("a roster user's Groups tab fills available vertical space without a second scrollbar", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ height: 1000, width: 1280 });
  const roster = await openOrgManagerTable(
    page,
    "tablet",
    "directory",
    "Roster",
  );
  await roster.locator("tbody tr.mini-app-table-row").first().click();

  await page.getByRole("tab", { name: "Groups", exact: true }).click();
  const listFrame = page.locator(
    ".mini-app-virtual-list-frame.org-manager-virtual-list",
  );
  await expect(listFrame).toBeVisible({ timeout: 60_000 });
  await settleAnimations(page);

  const fit = await measureScrollFrame(listFrame, 2_000);
  expect(fit.frame.height).toBeGreaterThan(550);
  expect(fit.frame.bottom).toBeCloseTo(fit.main.bottom, 0);
  expect(fit.frame.scrollHeight).toBeGreaterThan(fit.frame.clientHeight);
  expect(fit.main.scrollHeight).toBeLessThanOrEqual(fit.main.clientHeight);
});
