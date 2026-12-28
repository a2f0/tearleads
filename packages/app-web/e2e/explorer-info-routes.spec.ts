import {
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  getInfoTable,
  getInfoTableRows,
  openContainerInfoTab,
  openDocumentInfoTab,
  PHONE_VIEWPORT,
  SIGNED_IN_FOLDER,
  SIGNED_IN_NOTE,
  seedSignedInGetInfo,
  showEditRanges,
} from "./signedInGetInfo";
import { SIGNED_IN_APP_URL } from "./signedInServer";
import { switchToWindowedDesktop } from "./windowedDesktop";

/*
 * What Get Info and a sync lane have open is on Explorer's route: the tab, and
 * the row open in its table's place. So each reopens from its link, stays in
 * the pane under its tabs, and Back leads out of it the way the reader came in.
 * Seeding the folder and note is the slow part, so all tests share a page.
 */
const TABLET_VIEWPORT = { width: 1180, height: 820 };

test.use({ baseURL: SIGNED_IN_APP_URL });
test.setTimeout(120_000);

let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext({ viewport: TABLET_VIEWPORT });
  page = await context.newPage();
  await seedSignedInGetInfo(page);
});

test.beforeEach(async () => {
  // The browser keeps the choice of windows, and the tests share it.
  const leaveWindows = page.getByRole("button", {
    exact: true,
    name: "Switch to iPad / mobile layout",
  });
  if (await leaveWindows.isVisible()) {
    await leaveWindows.click();
  }
  await page.setViewportSize(TABLET_VIEWPORT);
});

test.afterAll(async () => {
  await context.close();
});

function openRow(scope: Locator | Page): Locator {
  return scope.getByRole("tabpanel").getByRole("region");
}

async function expectSelectedTab(name: string): Promise<void> {
  await expect(page.getByRole("tab", { exact: true, name })).toHaveAttribute(
    "aria-selected",
    "true",
    { timeout: 60_000 },
  );
}

test("a row opens under its tabs on a tablet, and reopens from its link", async () => {
  await openContainerInfoTab(page, SIGNED_IN_FOLDER, "Security");
  await expect(page).toHaveURL(/\/containers\/[^/]+\/info\/security$/u);
  const path = getInfoTable(page, "path");
  await getInfoTableRows(path).last().click();
  await expect(openRow(page)).toBeVisible();
  await expect(page).toHaveURL(/\/containers\/[^/]+\/info\/security\/[^/]+$/u);

  await expect(page.getByRole("dialog")).toHaveCount(0);
  const tabs = await page.getByRole("tablist").boundingBox();
  const row = await openRow(page).boundingBox();
  if (!tabs || !row) {
    throw new Error("Expected the tabs above the open row.");
  }
  expect(row.y).toBeGreaterThanOrEqual(tabs.y + tabs.height);

  await page.reload();
  await expect(openRow(page)).toBeVisible({ timeout: 60_000 });
  await expectSelectedTab("Security");
  await page.goBack();
  await expect(path).toBeVisible();
  await expect(page).toHaveURL(/\/info\/security$/u);
});

test("a tab reopens from its link, and Back leaves Get Info from it", async () => {
  await openDocumentInfoTab(page, SIGNED_IN_FOLDER, SIGNED_IN_NOTE, "Links");
  await expect(page).toHaveURL(/\/documents\/[^/]+\/info\/links$/u);
  await page.reload();
  await expectSelectedTab("Links");
  await page.getByRole("tab", { exact: true, name: "Security" }).click();
  await expect(page).toHaveURL(/\/info\/security$/u);
  await page.goBack();
  await expect(page).not.toHaveURL(/\/info/u);
});

test("an attachment reopens from its link; one that is gone shows the table", async () => {
  await openDocumentInfoTab(page, SIGNED_IN_FOLDER, SIGNED_IN_NOTE, "Blobs");
  const attachments = getInfoTable(page, "attachments");
  await getInfoTableRows(attachments).first().locator("td").last().click();
  await expect(openRow(page)).toBeVisible();
  await page.reload();
  await expect(openRow(page)).toBeVisible({ timeout: 60_000 });

  await page.goto(page.url().replace(/[^/]+$/u, "gone"));
  await expect(attachments).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(/\/info\/blobs$/u);
});

test("an edit range reopens from its link, and a phone's Back unwinds it", async () => {
  await page.setViewportSize(PHONE_VIEWPORT);
  await openDocumentInfoTab(
    page,
    SIGNED_IN_FOLDER,
    SIGNED_IN_NOTE,
    "Attribution",
  );
  await showEditRanges(page);
  const ranges = getInfoTable(page, "editRanges");
  await getInfoTableRows(ranges).first().click();
  await expect(openRow(page)).toBeVisible();
  await page.reload();
  await expect(openRow(page)).toBeVisible({ timeout: 60_000 });

  const back = page.getByRole("button", { exact: true, name: "Back" });
  await back.click();
  await expect(ranges).toBeVisible();
  await back.click();
  await expect(page).not.toHaveURL(/\/info/u);
});

test("a sync lane's tab reopens from its link", async () => {
  await page.goto("/app/explorer/sync");
  await page
    .getByRole("tabpanel")
    .locator("tbody > tr")
    .first()
    .click({ timeout: 60_000 });
  await page.getByRole("tab", { exact: true, name: "Coordinator" }).click();
  await expect(page).toHaveURL(/\/sync\/lanes\/[^/]+\/coordinator$/u);
  await page.reload();
  await expectSelectedTab("Coordinator");
});

test("in a window, Back leads from a row to its table", async () => {
  await openContainerInfoTab(page, SIGNED_IN_FOLDER, "Security");
  const link = page.url();
  await switchToWindowedDesktop(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(link);
  const explorer = page
    .locator(".pane:not(.pane-hidden)")
    .first()
    .getByRole("region", { exact: true, name: "Explorer" });
  const rows = explorer.getByRole("tabpanel").locator("tbody > tr");
  await rows.last().click({ timeout: 60_000 });
  await expect(openRow(explorer)).toBeVisible();
  await explorer.getByRole("button", { exact: true, name: "Back" }).click();
  await expect(rows.last()).toBeVisible();
  await expect(openRow(explorer)).toHaveCount(0);
});
