import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { SIGNED_IN_APP_URL } from "./signedInServer";
import { openSignedInWindowedDesktop } from "./windowedDesktop";

/*
 * What Identity Manager and Backup / Restore have open is on their routes: a
 * session, and the tab showing. So each reopens from its link, and Back leads
 * out of it the way the reader came in. Signed in, because only an account has
 * sessions.
 */
test.use({ baseURL: SIGNED_IN_APP_URL });
test.setTimeout(120_000);

const SESSION_PATH = /\/app\/identity-manager\/active-sessions\/[^/]+$/u;
const SESSIONS_PATH = /\/app\/identity-manager\/active-sessions$/u;

/** This browser's session. By its menu, for a loading table has a row too. */
function sessionRow(page: Page, scope: Locator | Page = page): Locator {
  return scope.getByRole("row").filter({
    has: page.getByRole("button", { name: /^Actions for Current session/u }),
  });
}

function openSession(scope: Locator | Page): Locator {
  return scope.getByText("Current Session", { exact: true });
}

function tab(scope: Locator | Page, name: string): Locator {
  return scope.getByRole("tab", { exact: true, name });
}

test("a session opens beside the sections on a tablet, and reopens from its link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/identity-manager/active-sessions");
  await sessionRow(page).click({ timeout: 60_000 });
  await expect(openSession(page)).toBeVisible();
  await expect(page).toHaveURL(SESSION_PATH);

  await expect(page.getByRole("dialog")).toHaveCount(0);
  const sections = await page.locator(".routed-pane-sidebar").boundingBox();
  const detail = await openSession(page).boundingBox();
  if (!sections || !detail) {
    throw new Error("Expected the sections beside the session.");
  }
  expect(detail.x).toBeGreaterThanOrEqual(sections.x + sections.width);

  await page.reload();
  await expect(openSession(page)).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(SESSION_PATH);
  await page.goBack();
  await expect(sessionRow(page)).toBeVisible();
  await expect(page).toHaveURL(SESSIONS_PATH);
});

test("a link to a session that has ended shows the list", async ({ page }) => {
  await page.goto("/app/identity-manager/active-sessions/ended");
  await expect(sessionRow(page)).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(SESSIONS_PATH);
});

test("on a phone, Back leads from a session to the list, then the sections", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/identity-manager");
  await page
    .getByRole("button", { name: "Active Sessions" })
    .click({ timeout: 60_000 });
  await sessionRow(page).click({ timeout: 60_000 });
  await expect(openSession(page)).toBeVisible();

  const back = page.getByRole("button", { exact: true, name: "Back" });
  await back.click();
  await expect(sessionRow(page)).toBeVisible();
  await back.click();
  await expect(page).toHaveURL(/\/app\/identity-manager$/u);
});

test("in a window, Back leads from a session to the list", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSignedInWindowedDesktop(page);
  await page.goto("/app/identity-manager/active-sessions");
  const identityManager = page
    .locator(".pane:not(.pane-hidden)")
    .first()
    .getByRole("region", { exact: true, name: "Identity Manager" });

  await sessionRow(page, identityManager).click({ timeout: 60_000 });
  await expect(openSession(identityManager)).toBeVisible();
  await identityManager
    .getByRole("button", { exact: true, name: "Back" })
    .click();
  await expect(sessionRow(page, identityManager)).toBeVisible();
});

for (const { app, name, path } of [
  { app: "identity-manager/recovery-key", name: "Recovery", path: "recovery" },
  { app: "backup-restore", name: "Restore", path: "restore" },
]) {
  test(`the ${name} tab of ${app} reopens from its link`, async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 820 });
    await page.goto(`/app/${app}`);
    await tab(page, name).click({ timeout: 60_000 });
    await expect(page).toHaveURL(new RegExp(`/app/${app}/${path}$`, "u"));
    await page.reload();
    await expect(tab(page, name)).toHaveAttribute("aria-selected", "true", {
      timeout: 60_000,
    });
    await tab(page, "Backup").click();
    await expect(page).toHaveURL(new RegExp(`/app/${app}$`, "u"));
  });
}
