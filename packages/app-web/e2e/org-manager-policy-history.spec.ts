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
