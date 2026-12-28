import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { SIGNED_IN_APP_URL } from "./signedInServer";
import { openSignedInWindowedDesktop } from "./windowedDesktop";

/*
 * What Org Manager has open is on its route: a user of the roster, and the tab
 * showing on a user, a group, or the organization's usage. So each reopens from
 * its link, and Back leads out of it the way the reader came in. Signed in,
 * because registration puts the account's owner in the roster and in Admins.
 */
test.use({ baseURL: SIGNED_IN_APP_URL });
test.setTimeout(120_000);

const USER_PATH = /\/app\/org-manager\/directory\/[^/]+$/u;
const USER_GROUPS_PATH = /\/app\/org-manager\/directory\/[^/]+\/groups$/u;

function rosterRow(scope: Locator | Page): Locator {
  return scope.getByRole("table", { name: "Roster" }).locator("tbody tr");
}

function tab(scope: Locator | Page, name: string): Locator {
  return scope.getByRole("tab", { exact: true, name });
}

async function openOwner(page: Page): Promise<void> {
  await rosterRow(page).first().click({ timeout: 60_000 });
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(USER_PATH);
}

test("a user opens beside the sections on a tablet, and reopens from a link to a tab", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/org-manager/directory");
  await openOwner(page);

  await expect(page.getByRole("dialog")).toHaveCount(0);
  const sections = await page.locator(".routed-pane-sidebar").boundingBox();
  const tabs = await page
    .getByRole("tablist", { name: "Roster detail sections" })
    .boundingBox();
  if (!sections || !tabs) {
    throw new Error("Expected the sections beside the user.");
  }
  expect(tabs.x).toBeGreaterThanOrEqual(sections.x + sections.width);

  await tab(page, "Groups").click();
  await expect(page).toHaveURL(USER_GROUPS_PATH);
  await page.reload();
  const admins = page.getByRole("button", { name: /^Admins/u });
  await expect(admins).toBeVisible({ timeout: 60_000 });
  await expect(tab(page, "Groups")).toHaveAttribute("aria-selected", "true");

  // From one detail to another and back, to the tab that led there.
  await admins.click();
  await tab(page, "Grants").click();
  await expect(page).toHaveURL(/\/org-manager\/groups\/[^/]+\/grants$/u);
  await page.goBack();
  await expect(page).toHaveURL(USER_GROUPS_PATH);
  await expect(admins).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/org-manager\/directory$/u);
  await expect(rosterRow(page).first()).toBeVisible();
});

test("a link to a user the roster does not have shows the roster", async ({
  page,
}) => {
  await page.goto("/app/org-manager/directory/nobody/groups");
  await expect(rosterRow(page).first()).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/org-manager\/directory$/u);
  await expect(page.getByText("Failed to load user detail")).toHaveCount(0);
});

test("a group's grants and the device's usage reopen from their links", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/org-manager/groups");
  await page
    .getByRole("table", { name: "Groups" })
    .getByRole("row", { name: /\bAdmins\b/u })
    .click({ timeout: 60_000 });
  await tab(page, "Grants").click();
  await expect(page).toHaveURL(/\/org-manager\/groups\/[^/]+\/grants$/u);
  await page.reload();
  await expect(tab(page, "Grants")).toHaveAttribute("aria-selected", "true", {
    timeout: 60_000,
  });

  await page.goto("/app/org-manager/usage");
  await tab(page, "On device").click({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/org-manager\/usage\/device$/u);
  await page.reload();
  await expect(tab(page, "On device")).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 60_000 },
  );
});

test("on a phone, Back leads from a user to the roster, then the sections", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/org-manager");
  await page
    .getByRole("region", { name: "Org Manager content" })
    .getByRole("button", { name: "Roster" })
    .click({ timeout: 60_000 });
  await openOwner(page);

  const back = page.getByRole("button", { exact: true, name: "Back" });
  await back.click();
  await expect(rosterRow(page).first()).toBeVisible();
  await expect(page).toHaveURL(/\/org-manager\/directory$/u);
  await back.click();
  await expect(page).toHaveURL(/\/app\/org-manager$/u);
});

test("in a window, Back leads from a user to the roster and stays there", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSignedInWindowedDesktop(page);
  await page.goto("/app/org-manager/directory");
  const orgManager = page
    .locator(".pane:not(.pane-hidden)")
    .first()
    .getByRole("region", { exact: true, name: "Org Manager" });
  const back = orgManager.getByRole("button", { exact: true, name: "Back" });

  await rosterRow(orgManager).first().click({ timeout: 60_000 });
  await tab(orgManager, "Groups").click();
  await orgManager.getByRole("button", { name: /^Admins/u }).click();
  await expect(tab(orgManager, "Members")).toBeVisible();

  await back.click();
  await expect(tab(orgManager, "Groups")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await back.click();
  await expect(rosterRow(orgManager).first()).toBeVisible();
  await expect(back).toHaveCount(0);
});
