import { expect, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "./createFirstIdentity";
import { twoPagePdf } from "./pdfFixtures";

// The phone layout lists notes first, so an empty list offers to create one.
async function attachPdfToNewNote(page: Page, name: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/app/notes");
  await createFirstIdentity(page);
  await page.getByRole("button", { name: "No notes. Create one" }).click();
  await expect(
    page.getByRole("textbox", { name: "Notes editor" }),
  ).toBeEditable();
  await page.locator(".note-document-file-input").setInputFiles({
    buffer: twoPagePdf(),
    mimeType: "application/pdf",
    name,
  });
  await expect(
    page.getByRole("button", { name: `Open ${name}` }),
  ).toBeVisible();
}

function blobRow(page: Page, name: string) {
  return page
    .getByRole("table", { name: "Blob Browser" })
    .getByRole("row")
    .filter({ hasText: name });
}

test("a PDF's first page becomes its thumbnail in the blob list", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await attachPdfToNewNote(page, "drawn.pdf");
  await page.goto("/app/explorer/blobs");

  const image = blobRow(page, "drawn.pdf").locator(
    "img.explorer-blob-browser-thumb-image",
  );
  await expect(image).toBeVisible({ timeout: 30_000 });
  // A drawn page, not a broken image: the browser decoded the cached bytes.
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
});

test("with thumbnails off a PDF keeps its icon until they are turned on", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto("/app/notes");
  await page.evaluate(() =>
    localStorage.setItem("tearleads.thumbnails", "disabled"),
  );
  await attachPdfToNewNote(page, "undrawn.pdf");

  await page.goto("/app/display-properties");
  const toggle = page.getByRole("switch", { name: "Generate thumbnails" });
  await expect(toggle).not.toBeChecked();

  await page.goto("/app/explorer/blobs");
  const row = blobRow(page, "undrawn.pdf");
  await expect(row.locator(".explorer-blob-browser-thumb-icon")).toBeVisible();
  await expect(row.locator("img")).toHaveCount(0);

  await page.goto("/app/display-properties");
  await toggle.check();
  await page.goto("/app/explorer/blobs");
  await expect(
    blobRow(page, "undrawn.pdf").locator(
      "img.explorer-blob-browser-thumb-image",
    ),
  ).toBeVisible({ timeout: 30_000 });
});
