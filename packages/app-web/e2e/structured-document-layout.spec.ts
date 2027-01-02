import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { measureAttached } from "./domMeasure";
import { startNewDocument } from "./newDocument";
import { openWindowedDesktop } from "./windowedDesktop";

/*
 * Geometry for structured-document responsive property sheets
 * (`StructuredDocumentFields.css`). Read-only property sheets reflow across
 * wide tablet/desktop panes and floating windows so multi-property documents
 * (Vehicle, Eyeglass Prescription, Appliance) avoid single-column left-rail
 * sprawl, while collapsing cleanly to one column on phones with no overflow.
 */

interface Rect {
  readonly bottom: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly width: number;
}

const SAMPLE_AVATAR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#3f6d54"/></svg>';

async function readRects(
  label: string,
  locator: Locator,
): Promise<ReadonlyArray<Rect>> {
  return measureAttached(label, () =>
    locator.evaluateAll((elements) => {
      if (elements.length === 0) return null;
      for (const element of elements) {
        if (!element.isConnected) return null;
      }
      return elements.map((element) => {
        const { bottom, height, left, right, top, width } =
          element.getBoundingClientRect();
        return { bottom, height, left, right, top, width };
      });
    }),
  );
}

async function readRectTuple<N extends number>(
  label: string,
  locator: Locator,
  expectedCount: N,
): Promise<ReadonlyArray<Rect>> {
  const rects = await readRects(label, locator);
  if (rects.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} rects for ${label}, got ${rects.length}.`,
    );
  }
  return rects;
}

async function readThreeRects(
  label: string,
  locator: Locator,
): Promise<readonly [Rect, Rect, Rect]> {
  const [first, second, third] = await readRectTuple(label, locator, 3);
  if (!first || !second || !third) {
    throw new Error(`Expected 3 rects for ${label}.`);
  }
  return [first, second, third];
}

async function readRect(label: string, locator: Locator): Promise<Rect> {
  const [rect] = await readRectTuple(label, locator, 1);
  if (!rect) {
    throw new Error(`Expected 1 rect for ${label}.`);
  }
  return rect;
}

async function openExplorerWindow(page: Page): Promise<Locator> {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await openWindowedDesktop(page);

  const pane = page.locator(".pane:not(.pane-hidden)").first();
  await expect(pane).toBeVisible({ timeout: 30_000 });
  await expect(pane.locator(".pane-footer")).toBeVisible();
  await page
    .waitForLoadState("networkidle", { timeout: 2_000 })
    .catch(() => {});
  await pane.getByRole("button", { name: "Menu" }).click();
  await page
    .locator(".menu")
    .getByRole("button", { name: "Explorer", exact: true })
    .click();

  const explorerWindow = pane.locator(".window").last();
  await expect(explorerWindow).toBeVisible();
  return explorerWindow;
}

test("vehicle property sheet uses side-by-side sections on tablet landscape and desktop, and stacks on phone", async ({
  page,
}) => {
  // Tablet landscape (routed shell, 1rem = 16px).
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/explorer");
  await startNewDocument(page, "Vehicle");

  await page.getByLabel("Year").fill("2021");
  await page.getByLabel("Make").fill("Toyota");
  await page.getByLabel("Model").fill("RAV4");
  await page.getByLabel("VIN").fill("2T3P1RFV8MW123456");
  await page.getByLabel("License Plate").fill("8ABC123");
  await page.getByRole("button", { name: "Save", exact: true }).click();

  const readSheet = page.locator(".structured-document-read-fields");
  await expect(readSheet).toBeVisible();
  const sections = readSheet.locator(".structured-document-section");
  await expect(sections).toHaveCount(3);

  const [vehicleSection, registrationSection, purchaseSection] =
    await readThreeRects("vehicle tablet sections", sections);
  // 3 sections -> first (Vehicle) spans full width, Registration & Purchase
  // sit side-by-side beneath it.
  expect(registrationSection.top).toBeCloseTo(purchaseSection.top, 0);
  expect(purchaseSection.left).toBeGreaterThan(registrationSection.right);
  expect(vehicleSection.width).toBeGreaterThan(registrationSection.width * 1.5);
  expect(vehicleSection.right).toBeCloseTo(purchaseSection.right, 1);

  // Inside the Vehicle section, the avatar sits left of the multi-column fields.
  const vehicleLead = await readRect(
    "vehicle section avatar",
    sections.first().locator(".structured-document-section-leading"),
  );
  const vehicleBody = await readRect(
    "vehicle section body",
    sections.first().locator(".structured-document-section-body"),
  );
  expect(vehicleBody.left).toBeGreaterThanOrEqual(vehicleLead.right);
  expect(Math.abs(vehicleBody.top - vehicleLead.top)).toBeLessThan(16);

  const vehicleFields = sections
    .first()
    .locator(".structured-document-read-field");
  const vehicleFieldRects = await readRects(
    "vehicle section fields",
    vehicleFields,
  );
  const distinctColumns = new Set(
    vehicleFieldRects.map((rect) => Math.round(rect.left / 10)),
  );
  expect(distinctColumns.size).toBeGreaterThanOrEqual(2);

  // Service History is brought into view above the fold on tablet landscape.
  const serviceHistory = page.getByText("Service History", { exact: true });
  await expect(serviceHistory).toBeVisible();
  const serviceBox = await serviceHistory.boundingBox();
  expect(serviceBox).not.toBeNull();
  expect(serviceBox?.y ?? 9999).toBeLessThan(820);

  // Phone: collapses cleanly to 1 column with no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  const [mobileVehicle, mobileRegistration, mobilePurchase] =
    await readThreeRects("vehicle mobile sections", sections);
  expect(mobileRegistration.top).toBeGreaterThan(mobileVehicle.bottom - 1);
  expect(mobilePurchase.top).toBeGreaterThan(mobileRegistration.bottom - 1);
  expect(mobileRegistration.left).toBeCloseTo(mobilePurchase.left, 0);

  const overflow = await page
    .locator(".structured-document")
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test("eyeglass prescription compares OD and OS side-by-side in a desktop window", async ({
  page,
}) => {
  const explorerWindow = await openExplorerWindow(page);
  await startNewDocument(explorerWindow, "Eyeglass Prescription");
  await explorerWindow.getByLabel("Patient Name").fill("Alex Rivera");
  await explorerWindow.getByLabel("Right (OD) Sphere").fill("-2.25");
  await explorerWindow.getByLabel("Left (OS) Sphere").fill("-2.00");
  await explorerWindow
    .getByRole("button", { name: "Done", exact: true })
    .click();

  const sections = explorerWindow.locator(
    ".structured-document-read-fields .structured-document-section",
  );
  await expect(sections).toHaveCount(3);

  const [prescription, rightEye, leftEye] = await readThreeRects(
    "prescription windowed sections",
    sections,
  );
  // Windowed desktop: Prescription spans top, OD and OS sit side-by-side.
  expect(rightEye.top).toBeCloseTo(leftEye.top, 0);
  expect(leftEye.left).toBeGreaterThan(rightEye.right);
  expect(prescription.width).toBeGreaterThan(rightEye.width * 1.5);
});

test("appliance places leading avatar left of flat multi-column properties on wide panes and stacks on phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/explorer");
  await startNewDocument(page, "Appliance");

  await page.getByLabel("Appliance make").fill("Bosch");
  await page.getByLabel("Appliance model").fill("SHPM88Z75N");
  await page.getByLabel("Appliance serial number").fill("FD9912345678");
  await page.getByRole("button", { name: "Done", exact: true }).click();

  const lead = page.locator(".structured-document-lead");
  const fields = page.locator(".structured-document-read-fields");
  await expect(lead).toBeVisible();
  await expect(fields).toBeVisible();

  const leadBox = await readRect("appliance avatar lead", lead);
  const fieldsBox = await readRect("appliance read fields", fields);
  expect(fieldsBox.left).toBeGreaterThanOrEqual(leadBox.right);
  expect(Math.abs(fieldsBox.top - leadBox.top)).toBeLessThan(16);

  const fieldRects = await readRects(
    "appliance flat fields",
    fields.locator(".structured-document-read-field"),
  );
  const distinctColumns = new Set(
    fieldRects.map((rect) => Math.round(rect.left / 10)),
  );
  expect(distinctColumns.size).toBeGreaterThanOrEqual(2);

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileLead = await readRect("appliance mobile avatar lead", lead);
  const mobileFields = await readRect("appliance mobile read fields", fields);
  expect(mobileFields.top).toBeGreaterThan(mobileLead.bottom - 1);

  const overflow = await page
    .locator(".structured-document")
    .evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});

test("avatar crop dialog portals outside section/lead containers to cover its shell or window region", async ({
  page,
}) => {
  // Routed tablet: Vehicle's avatar sits inside a section query container;
  // opening the crop editor must cover the full `.routed-pane`.
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.goto("/app/explorer");
  await startNewDocument(page, "Vehicle");

  await page.getByLabel("Set Avatar", { exact: true }).setInputFiles({
    buffer: Buffer.from(SAMPLE_AVATAR_SVG),
    mimeType: "image/svg+xml",
    name: "vehicle.svg",
  });

  const routedDialog = page.getByRole("dialog", { name: "Set Avatar" });
  await expect(routedDialog).toBeVisible();
  const routedDialogBox = await readRect("routed avatar dialog", routedDialog);
  const routedPaneBox = await readRect(
    "routed pane",
    page.locator(".routed-pane"),
  );
  // Not trapped inside the section card: fills the entire routed shell.
  expect(routedDialogBox.left).toBeCloseTo(routedPaneBox.left, 0);
  expect(routedDialogBox.right).toBeCloseTo(routedPaneBox.right, 0);
  expect(routedDialogBox.top).toBeCloseTo(routedPaneBox.top, 0);
  expect(routedDialogBox.bottom).toBeCloseTo(routedPaneBox.bottom, 0);
  expect(
    await routedDialog.evaluate((el) =>
      el.closest(".structured-document-section"),
    ),
  ).toBeNull();
  await routedDialog.getByRole("button", { name: "Cancel" }).click();

  // Windowed desktop: Appliance's avatar sits inside the lead-band query
  // container; opening the crop editor must cover `.window-body-content`.
  const explorerWindow = await openExplorerWindow(page);
  await startNewDocument(explorerWindow, "Appliance");

  await explorerWindow.getByLabel("Set Avatar", { exact: true }).setInputFiles({
    buffer: Buffer.from(SAMPLE_AVATAR_SVG),
    mimeType: "image/svg+xml",
    name: "appliance.svg",
  });

  const windowDialog = explorerWindow.getByRole("dialog", {
    name: "Set Avatar",
  });
  await expect(windowDialog).toBeVisible();
  const windowDialogBox = await readRect("window avatar dialog", windowDialog);
  const windowContentBox = await readRect(
    "window content section",
    explorerWindow.locator(".window-body-content"),
  );
  expect(windowDialogBox.left).toBeCloseTo(windowContentBox.left, 0);
  expect(windowDialogBox.right).toBeCloseTo(windowContentBox.right, 0);
  expect(windowDialogBox.top).toBeCloseTo(windowContentBox.top, 0);
  expect(windowDialogBox.bottom).toBeCloseTo(windowContentBox.bottom, 0);
  expect(
    await windowDialog.evaluate((el) =>
      el.closest(".structured-document-lead-band"),
    ),
  ).toBeNull();
});
