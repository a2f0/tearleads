import type { Page } from "@playwright/test";
import { version as pdfjsVersion } from "pdfjs-dist/legacy/build/pdf.mjs";
import { expect, test } from "../appTest";
import {
  cjkPdf,
  fillablePdf,
  passwordProtectedPdf,
  twoPagePdf,
  uploadAndOpenPdf,
} from "../pdfFixtures";
import { openFromFooterMenu } from "../windowedDesktop";
import { countPdfWorkers, waitForPdfWorkersToEnd } from "./pdfWorkers";

/** Opens a PDF that asks for its password. */
async function openLockedPdf(page: Page, name: string) {
  const opened = await uploadAndOpenPdf(page, name, passwordProtectedPdf());
  await expect(
    opened.preview.getByText("This PDF requires a password."),
  ).toBeVisible();
  return opened;
}

test("PDF pages render inline without an open action", async ({ page }) => {
  test.setTimeout(90_000);
  const { preview, window } = await uploadAndOpenPdf(
    page,
    "inline-preview.pdf",
    twoPagePdf(),
  );
  await expect(preview.locator(".pdfViewer .page")).toHaveCount(2);
  await expect(preview.locator(".pdfViewer canvas").first()).toBeVisible();
  await expect(preview.locator(".textLayer").first()).toContainText("Page One");
  await expect(preview.getByText("1 / 2")).toBeVisible();
  await expect(window.getByRole("button", { name: "View PDF" })).toHaveCount(0);
});

test("a PDF opened in Explorer finds from the document header", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { preview, window } = await uploadAndOpenPdf(
    page,
    "header-find.pdf",
    twoPagePdf(),
  );
  await expect(preview.locator(".textLayer").first()).toContainText("Page One");
  // The header box stands in for the viewer toolbar's Find toggle.
  await expect(
    preview.getByRole("button", { name: "Find", exact: true }),
  ).toHaveCount(0);
  const header = window.locator(".explorer-document-header");
  const find = header.getByRole("searchbox", { name: "Find text" });
  await find.fill("Page");
  await expect(header.getByText("1 of 2")).toBeVisible();
  await find.press("Enter");
  await expect(header.getByText("2 of 2")).toBeVisible();
});

test("predefined CJK maps and decoder assets are served to the viewer", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const cmapRequest = page.waitForRequest((request) =>
    request.url().includes(`/pdfjs/${pdfjsVersion}/cmaps/UniJIS-UCS2-H.bcmap`),
  );
  const { preview } = await uploadAndOpenPdf(page, "cjk-preview.pdf", cjkPdf());
  await cmapRequest;
  await expect(preview.locator(".pdfViewer canvas")).toBeVisible();
  await expect(preview.locator(".textLayer")).toContainText("日");

  for (const asset of [
    "wasm/openjpeg.wasm",
    "wasm/jbig2.wasm",
    "standard_fonts/FoxitSerif.pfb",
  ]) {
    const response = await page.request.get(`/pdfjs/${pdfjsVersion}/${asset}`);
    expect(response.ok()).toBe(true);
    expect((await response.body()).byteLength).toBeGreaterThan(0);
  }
});

test("fillable PDF fields are previewed without editable controls", async ({
  page,
}) => {
  const pdf = fillablePdf();
  expect(pdf.toString()).toContain("/AcroForm");
  const { preview } = await uploadAndOpenPdf(page, "form.pdf", pdf);
  await expect(preview.locator(".pdfViewer canvas")).toBeVisible();
  await expect(preview.locator(".annotationLayer input")).toHaveCount(0);
});

test("password-protected PDFs support retry and unlock", async ({ page }) => {
  const { preview } = await openLockedPdf(page, "encrypted.pdf");
  await preview.getByLabel("PDF password").fill("wrong");
  await preview.getByRole("button", { name: "Unlock" }).click();
  await expect(
    preview.getByText("Incorrect PDF password. Try again."),
  ).toBeVisible();
  await preview.getByLabel("PDF password").fill("secret");
  await preview.getByRole("button", { name: "Unlock" }).click();
  await expect(preview.getByText("1 / 1")).toBeVisible();
  await expect(preview.locator(".pdfViewer canvas")).toBeVisible();
});

test("password prompt can be cancelled", async ({ page }) => {
  const { preview } = await openLockedPdf(page, "cancel-encrypted.pdf");
  await preview.getByRole("button", { name: "Cancel" }).click();
  await expect(preview.getByText("PDF preview cancelled.")).toBeVisible();
  await expect(preview.getByText("PDF preview unavailable")).toBeVisible();
  await expect(preview.getByText("Loading PDF...")).toHaveCount(0);
});

test("closing while awaiting a password releases the PDF worker", async ({
  page,
}) => {
  await countPdfWorkers(page);
  const { window } = await openLockedPdf(page, "close-encrypted.pdf");
  await window.locator(".window-close").click();
  await waitForPdfWorkersToEnd(page);
});

test("closing and reopening PDFs releases their workers", async ({ page }) => {
  test.setTimeout(90_000);
  await countPdfWorkers(page);

  const { preview, window } = await uploadAndOpenPdf(
    page,
    "reopen.pdf",
    twoPagePdf(),
  );
  await expect(preview.locator(".pdfViewer canvas").first()).toBeVisible();
  await window.locator(".window-close").click();
  const firstWorkerCount = await waitForPdfWorkersToEnd(page);

  await openFromFooterMenu(page, "Explorer");
  const reopenedWindow = page.locator(".window").first();
  await reopenedWindow
    .locator(".explorer-item-row-button", { hasText: "reopen.pdf" })
    .first()
    .click();
  await expect(
    reopenedWindow.locator(".pdfViewer canvas").first(),
  ).toBeVisible();
  await reopenedWindow.locator(".window-close").click();
  await waitForPdfWorkersToEnd(page, firstWorkerCount);
});
