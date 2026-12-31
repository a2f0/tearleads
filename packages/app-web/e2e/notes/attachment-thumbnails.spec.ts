import { expect, type Locator, type Page, test } from "@playwright/test";
import { createFirstIdentity } from "../createFirstIdentity";
import { twoPagePdf } from "../pdfFixtures";
import { attachToNewNote } from "./noteAttachments";

function attachPdfToNewNote(page: Page, name: string) {
  return attachToNewNote(page, {
    buffer: twoPagePdf(),
    mimeType: "application/pdf",
    name,
  });
}

function blobRow(page: Page, name: string) {
  return page
    .getByRole("table", { name: "Blob Browser" })
    .getByRole("row")
    .filter({ hasText: name });
}

// A drawn page, not a broken image: the browser decoded the cached bytes.
async function expectDrawnImage(image: Locator): Promise<void> {
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
}

test("a PDF's first page becomes its thumbnail in the blob list", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await attachPdfToNewNote(page, "drawn.pdf");
  await page.goto("/app/explorer/blobs");

  await expectDrawnImage(
    blobRow(page, "drawn.pdf").locator("img.explorer-blob-browser-thumb-image"),
  );
});

test("a PDF attached to a note shows its first page on its tile", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await attachPdfToNewNote(page, "tiled.pdf");

  await expectDrawnImage(
    page
      .getByRole("button", { name: "Open tiled.pdf" })
      .locator("img.note-document-attachment-thumb-image"),
  );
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

// Minimal valid 1x1 red PNG.
const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function expectExplorerThumbnails(
  page: Page,
  itemSelector: string,
  imageSelector: string,
  names: readonly string[],
): Promise<void> {
  for (const name of names) {
    const image = page
      .locator(itemSelector, { hasText: name })
      .first()
      .locator(imageSelector);
    await expectDrawnImage(image);
    await expect(image).toHaveCSS("pointer-events", "none");
  }
}

test("uploaded photos and PDFs show thumbnails across Explorer item views", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/app/explorer");
  await createFirstIdentity(page);

  const upload = page.getByRole("button", { name: "Upload", exact: true });
  await expect(upload).toBeEnabled({ timeout: 30_000 });
  const chooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await chooser).setFiles([
    { buffer: ONE_PIXEL_PNG, mimeType: "image/png", name: "sunset.png" },
    { buffer: twoPagePdf(), mimeType: "application/pdf", name: "handbook.pdf" },
  ]);

  const uploadedNames = ["sunset.png", "handbook.pdf"];
  await expectExplorerThumbnails(
    page,
    ".explorer-item-row-button",
    "img.mini-app-item-thumb-image",
    uploadedNames,
  );

  await page
    .getByRole("button", { name: "Switch to large rows", exact: true })
    .click();
  await expectExplorerThumbnails(
    page,
    ".explorer-item-row-button",
    ".mini-app-item-thumb img.mini-app-item-thumb-image",
    uploadedNames,
  );

  await page
    .getByRole("button", { name: "Switch to grid", exact: true })
    .click();
  await expectExplorerThumbnails(
    page,
    ".mini-app-item-tile",
    "img.mini-app-item-thumb-image",
    uploadedNames,
  );
});
