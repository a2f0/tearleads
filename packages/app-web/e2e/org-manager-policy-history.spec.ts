import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { settleAnimations } from "./searchPage";
import { SIGNED_IN_APP_URL } from "./signedInServer";

/*
 * An organization's policy history lists one signed version to a line, and a
 * line opens the version's detail. Signed in, because registration signs the
 * organization's first version, which founds its Admins and Members groups.
 */
test.use({ baseURL: SIGNED_IN_APP_URL });

const FOUNDING_CHANGE = /^Group created: (?:Admins|Members)$/u;

async function openPolicyHistory(page: Page): Promise<Locator> {
  await page.goto("/app/org-manager/organization");
  await page
    .getByRole("tab", { name: "Policy history" })
    .click({ timeout: 60_000 });
  const history = page.getByRole("table", { name: "Policy history" });
  await expect(foundingRow(history)).toBeVisible({ timeout: 60_000 });
  await settleAnimations(page);
  return history;
}

/** Versions are listed newest first, so the first one signed is last. */
function foundingRow(history: Locator): Locator {
  return history.locator("tbody tr.org-manager-policy-history-row").last();
}

/** How far the table runs past its frame, and the page past the screen. */
async function readOverflow(history: Locator) {
  return history.evaluate((table) => {
    const frame = table.closest(".mini-app-table-frame");
    if (!frame) {
      throw new Error("Expected the table's frame.");
    }
    return {
      frame: frame.scrollWidth - frame.clientWidth,
      page: document.documentElement.scrollWidth - window.innerWidth,
      scrollsInside: frame.scrollHeight - frame.clientHeight,
    };
  });
}

const FITS = { frame: 0, page: 0, scrollsInside: 0 };

async function expectFoundingDetail(page: Page, history: Locator) {
  await foundingRow(history).click();
  const detail = page.getByRole("dialog", { name: "Version 1" });
  await expect(detail.getByText(FOUNDING_CHANGE)).toHaveCount(2);
  await expect(detail.getByText("State hash")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  await expect(foundingRow(history)).toBeFocused();
}

test("policy history lists a version to a line, which opens its detail", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  const history = await openPolicyHistory(page);
  const row = foundingRow(history);

  await expect(history.getByRole("columnheader")).toHaveText([
    "Change",
    "Signed by",
    "Version",
    "Date",
  ]);
  await expect(row.getByText(FOUNDING_CHANGE)).toBeVisible();
  await expect(row.getByText("+1 more")).toBeVisible();
  expect(await readOverflow(history)).toEqual(FITS);
  await expectFoundingDetail(page, history);
});

test("policy history folds a version onto two lines on a phone", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const history = await openPolicyHistory(page);
  const row = foundingRow(history);

  await expect(row.locator(".mini-app-compact-table-line")).toHaveCount(2);
  expect((await row.boundingBox())?.height).toBe(56);
  await expect(row.getByText("+1 more")).toBeVisible();
  expect(await readOverflow(history)).toEqual(FITS);
  await expectFoundingDetail(page, history);
});

async function expectUnclippedMissingGroupDetailsRow(row: Locator) {
  const change = row.locator(
    ".org-manager-policy-summary > .mini-app-table-text:first-child",
  );
  const notice = row.getByText("Group details unavailable");
  await expect(change).toBeVisible();
  await expect(notice).toBeVisible();
  await expect(row.getByText(/\+\d+ more/u)).toHaveCount(0);

  const layout = await row.evaluate((rowEl) => {
    const cell = rowEl.querySelector("td");
    const changeEl = rowEl.querySelector(
      ".org-manager-policy-summary > .mini-app-table-text:first-child",
    );
    const noticeEl = rowEl.querySelector(".org-manager-policy-summary-notice");
    if (!cell || !changeEl || !noticeEl) {
      throw new Error("Expected change cell, change text, and notice.");
    }
    const cellRect = cell.getBoundingClientRect();
    const changeRect = changeEl.getBoundingClientRect();
    const noticeRect = noticeEl.getBoundingClientRect();
    return {
      cellRight: cellRect.right,
      cellBottom: cellRect.bottom,
      changeWidth: changeRect.width,
      changeHeight: changeRect.height,
      noticeWidth: noticeRect.width,
      noticeHeight: noticeRect.height,
      noticeRight: noticeRect.right,
      noticeBottom: noticeRect.bottom,
      noticeOverflowX: noticeEl.scrollWidth - noticeEl.clientWidth,
      noticeOverflowY: noticeEl.scrollHeight - noticeEl.clientHeight,
    };
  });
  expect(layout.changeWidth).toBeGreaterThan(20);
  expect(layout.changeHeight).toBeGreaterThan(0);
  expect(layout.noticeWidth).toBeGreaterThan(0);
  expect(layout.noticeHeight).toBeGreaterThan(0);
  expect(layout.noticeRight).toBeLessThanOrEqual(layout.cellRight + 1);
  expect(layout.noticeBottom).toBeLessThanOrEqual(layout.cellBottom + 1);
  expect(layout.noticeOverflowX).toBeLessThanOrEqual(0);
  expect(layout.noticeOverflowY).toBeLessThanOrEqual(0);
}

test("missing group details stay visible and unclipped alongside membership changes at narrow desktop and phone widths", async ({
  page,
}) => {
  test.setTimeout(180_000);
  let abortedDirectoryHistory = false;
  await page.route("**/organizations/*/policy-history*", (route) => {
    abortedDirectoryHistory = true;
    return route.abort();
  });

  // Right above the 760px tablet breakpoint so the table stays unfolded with
  // its Change column squeezed near the 10rem minimum width.
  await page.setViewportSize({ width: 780, height: 800 });
  // Registration persists the founding directory and group policies locally so
  // warm reads work offline with zero HTTP. Wait for sign-in (`POST /auth/verify`)
  // and initial sync to finish, then block group policy reads and clear derived
  // policy caches via Rebuild Sync State so this cold read exercises the
  // missing-details row.
  const verified = page.waitForResponse(
    (res) =>
      res.request().method() === "POST" &&
      res.url().includes("/auth/verify") &&
      res.ok(),
    { timeout: 60_000 },
  );
  await page.goto("/app/explorer/sync");
  const rebuild = page.getByRole("button", { name: "Rebuild Sync State" });
  await expect(rebuild).toBeVisible({ timeout: 60_000 });
  await verified;
  await expect(
    page
      .getByRole("table", { name: "Sync Lanes" })
      .getByRole("row", { name: /Containers.*Complete/u }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(
    page.getByRole("button", { exact: true, name: "All changes synced" }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(rebuild).toBeEnabled({ timeout: 60_000 });

  await page.route("**/principals/group/*/policy*", (route) => route.abort());
  // `confirmRootChildListing` in Rebuild Sync State issues
  // `POST /containers/documents/query` only after `clearPrincipalPolicyCaches`
  // commits and the root listing returns (open-time catch-up never queries
  // child documents).
  await Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        res.url().includes("/containers/documents/query") &&
        res.ok(),
      { timeout: 60_000 },
    ),
    rebuild.click(),
  ]);
  await expect(rebuild).toBeEnabled({ timeout: 60_000 });

  const history = await openPolicyHistory(page);
  expect(abortedDirectoryHistory).toBe(true);
  await expect(history.getByRole("columnheader")).toHaveCount(4);
  const desktopRow = foundingRow(history);
  await expectUnclippedMissingGroupDetailsRow(desktopRow);

  // Folded phone row.
  await page.setViewportSize({ width: 390, height: 844 });
  await settleAnimations(page);
  await expect(desktopRow.locator(".mini-app-compact-table-line")).toHaveCount(
    2,
  );
  await expectUnclippedMissingGroupDetailsRow(desktopRow);
  expect(await readOverflow(history)).toEqual(FITS);
});

test("warm policy history renders without calling the policy-history endpoint", async ({
  page,
}) => {
  test.setTimeout(90_000);
  let policyHistoryRequests = 0;
  await page.route("**/organizations/*/policy-history*", (route) => {
    policyHistoryRequests += 1;
    return route.continue();
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  const history = await openPolicyHistory(page);
  const row = foundingRow(history);
  await expect(row.getByText(FOUNDING_CHANGE)).toBeVisible();
  await expect(row.getByText("+1 more")).toBeVisible();
  await expectFoundingDetail(page, history);
  expect(policyHistoryRequests).toBe(0);
});
