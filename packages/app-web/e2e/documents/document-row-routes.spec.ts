import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import { expectLinkedBesideSidebar } from "../routedSidebar";
import { appWindow, switchToWindowedDesktop } from "../windowedDesktop";

/*
 * The detail of a document's row opens in the document's place and is on its
 * route. So it reopens from its link, and Back leads out of it to the document.
 */
test.setTimeout(120_000);

const ROW_PATH =
  /\/app\/explorer\/containers\/[^/]+\/documents\/[^/]+\/rows\/[^/]+$/u;
const ADDRESS_PATH = /\/app\/contacts\/contact\/[^/]+\/addresses\/[^/]+$/u;

async function createReading(page: Page): Promise<void> {
  await page.goto("/app/explorer");
  await page
    .getByRole("button", { name: "New Document" })
    .click({ timeout: 60_000 });
  await page
    .getByRole("button", { exact: true, name: "Blood Pressure" })
    .click();
  await page.getByRole("button", { name: "Add Reading" }).click();
  await page.getByLabel("Quick add systolic").fill("120");
  await page.getByLabel("Quick add diastolic").fill("80");
  await page.getByRole("button", { exact: true, name: "Save Reading" }).click();
  await expect(rowActions(page)).toBeVisible();
}

function rowActions(scope: Locator | Page): Locator {
  return scope.getByRole("button", { name: "Reading 1 actions" });
}

function openRow(scope: Locator | Page): Locator {
  return scope.getByRole("region", { exact: true, name: "Reading 1" });
}

/** Waits until a scroll that has just happened was announced. */
async function nextFrame(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function openAttribution(page: Page, scope: Locator | Page) {
  // A scroll closes a menu, so the row is in view before its menu opens.
  await rowActions(scope).scrollIntoViewIfNeeded();
  await nextFrame(page);
  await rowActions(scope).click();
  await page.getByRole("button", { exact: true, name: "Attribution" }).click();
  await expect(openRow(scope)).toBeVisible();
  // The document waits behind its row, and takes no part in what is on screen.
  await expect(rowActions(scope)).toBeHidden();
}

test("a row opens beside the sidebar on a tablet, and reopens from its link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await createReading(page);
  await page.getByRole("button", { name: "Show Sidebar" }).click();
  await openAttribution(page, page);
  await expectLinkedBesideSidebar(page, openRow(page), ROW_PATH);
  await page.goBack();
  await expect(rowActions(page)).toBeVisible();
  await expect(openRow(page)).toHaveCount(0);
});

test("on a phone, Back leads from a row to its document", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createReading(page);
  await openAttribution(page, page);
  await page.getByRole("button", { exact: true, name: "Back" }).click();
  await expect(rowActions(page)).toBeInViewport();
  await expect(rowActions(page)).toBeFocused();
});

test("in a window, Back leads from a row to its document", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await createReading(page);
  await switchToWindowedDesktop(page);
  const explorer = appWindow(page, "Explorer");
  await explorer
    .getByRole("button", { exact: true, name: "Blood Pressure Tracker" })
    .click();
  await openAttribution(page, explorer);
  await explorer.getByRole("button", { exact: true, name: "Back" }).click();
  await expect(rowActions(explorer)).toBeVisible();
  await expect(openRow(explorer)).toHaveCount(0);
});

test("a contact's address opens beside the contacts, and reopens from its link", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/contacts/new");
  await page.getByLabel("Nickname", { exact: true }).fill("Maple");
  await page.getByRole("button", { exact: true, name: "Create" }).click();
  await page.getByRole("button", { exact: true, name: "Edit" }).click();
  await page.getByRole("button", { name: "Add address" }).click();
  await page.getByLabel("Label", { exact: true }).fill("Home");
  await page.getByLabel("Street address", { exact: true }).fill("17 Maple St");
  await page.getByRole("button", { exact: true, name: "Save address" }).click();
  await page.getByRole("button", { exact: true, name: "Done" }).click();
  const details = page.getByRole("button", { name: "Details / attribution" });
  await details.click();
  await expectLinkedBesideSidebar(
    page,
    page.getByRole("region", {
      exact: true,
      name: "Maple: Home — attribution",
    }),
    ADDRESS_PATH,
  );
  await page.goBack();
  await expect(details).toBeVisible();
});
