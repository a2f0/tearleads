import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./appTest";
import { expectPlays, longXml, silentSound } from "./mediaFixtures";
import type { AttachedFile } from "./noteAttachments";
import { twoPagePdf } from "./pdfFixtures";

/*
 * On a phone (compact routed tier, 390×844), clicking into a PDF, photo, or
 * JSON file gives the document content the screen instead of chewing up half
 * the viewport with a blob-browser stack of File Name / File Type / Size rows.
 */

const MOBILE_VIEWPORT = { height: 844, width: 390 } as const;

const SAMPLE_PHOTO = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">
  <rect width="600" height="900" fill="#2d6a4f"/>
  <circle cx="300" cy="360" r="140" fill="#f4a261"/>
</svg>`;

const LONG_JSON = JSON.stringify(
  Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [
      `setting_${index + 1}`,
      index === 3 ? "zebra-value" : `value-${index + 1}`,
    ]),
  ),
  null,
  2,
);

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected a rendered box.");
  }
  return box;
}

async function uploadAndOpenOnMobile(
  page: Page,
  file: AttachedFile,
): Promise<void> {
  await page.setViewportSize(MOBILE_VIEWPORT);
  await page.goto("/app/explorer");
  const upload = page.getByRole("button", { name: "Upload", exact: true });
  await expect(upload).toBeEnabled({ timeout: 30_000 });
  const chooser = page.waitForEvent("filechooser");
  await upload.click();
  await (await chooser).setFiles(file);

  const row = page
    .locator(".explorer-item-row-button", { hasText: file.name })
    .first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click();
}

test("mobile compact PDF owns the pane above a collapsible Details bar", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await uploadAndOpenOnMobile(page, {
    buffer: twoPagePdf(),
    mimeType: "application/pdf",
    name: "compact-lease.pdf",
  });

  const preview = page.getByLabel("PDF preview");
  await expect(preview.locator(".pdfViewer .page")).toHaveCount(2, {
    timeout: 30_000,
  });
  await expect(preview.locator(".pdfViewer canvas").first()).toBeVisible();
  await expect(preview.getByText("1 / 2")).toBeVisible();

  const toggle = page.getByRole("button", { name: /Details/u });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText(/PDF · \d+ B/u);
  await expect(page.getByText("application/pdf")).toHaveCount(0);

  const mainBox = await boxOf(page.locator(".routed-pane-main"));
  const previewBox = await boxOf(preview);
  const detailsBox = await boxOf(page.locator(".file-document-details"));
  // Edge-to-edge preview filling >75% of the main pane above a compact bar.
  expect(previewBox.x).toBeCloseTo(mainBox.x, 0);
  expect(previewBox.width).toBeCloseTo(mainBox.width, 0);
  expect(previewBox.height / mainBox.height).toBeGreaterThan(0.75);
  expect(detailsBox.height).toBeLessThanOrEqual(64);
  expect(detailsBox.y).toBeCloseTo(previewBox.y + previewBox.height, 0);
  expect(detailsBox.y + detailsBox.height).toBeCloseTo(
    mainBox.y + mainBox.height,
    0,
  );

  // Header Find toggle searches the PDF on demand.
  const header = page.locator(".explorer-document-header");
  const findToggle = header.getByRole("button", { name: "Find", exact: true });
  await expect(findToggle).toBeVisible();
  await findToggle.click();
  const findInput = page.getByRole("searchbox", { name: "Find text" });
  await findInput.fill("Page");
  await expect(page.getByText("1 of 2")).toBeVisible();
  await findInput.press("Escape");
  await expect(findInput).toHaveCount(0);

  // Expanding Details shows metadata while keeping the PDF visible above.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("application/pdf")).toBeVisible();
  const expandedPreviewBox = await boxOf(preview);
  expect(expandedPreviewBox.height).toBeGreaterThan(200);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  // Edit auto-expands Details with the File Name input; Done collapses back.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByLabel("File Name")).toBeVisible();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("application/pdf")).toHaveCount(0);
});

test("mobile compact photo owns the pane without blob-browser metadata or Find clutter", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await uploadAndOpenOnMobile(page, {
    buffer: Buffer.from(SAMPLE_PHOTO),
    mimeType: "image/svg+xml",
    name: "sunset-photo.svg",
  });

  const preview = page.getByLabel("File preview");
  const image = preview.locator("img.file-document-media-preview");
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect(image).toHaveJSProperty("complete", true);

  // Photos have no searchable text, so no Find toggle clutters the header.
  const header = page.locator(".explorer-document-header");
  await expect(
    header.getByRole("button", { name: "Find", exact: true }),
  ).toHaveCount(0);

  const toggle = page.getByRole("button", { name: /Details/u });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText(/Image · .+ · 600 × 900/u);
  await expect(page.getByText("image/svg+xml")).toHaveCount(0);

  const mainBox = await boxOf(page.locator(".routed-pane-main"));
  const previewBox = await boxOf(preview);
  const detailsBox = await boxOf(page.locator(".file-document-details"));
  expect(previewBox.x).toBeCloseTo(mainBox.x, 0);
  expect(previewBox.width).toBeCloseTo(mainBox.width, 0);
  expect(previewBox.height / mainBox.height).toBeGreaterThan(0.75);
  expect(detailsBox.height).toBeLessThanOrEqual(64);
  expect(detailsBox.y + detailsBox.height).toBeCloseTo(
    mainBox.y + mainBox.height,
    0,
  );

  // Tapping the photo still launches the full-screen zoomable viewer.
  await preview.getByRole("button", { name: "Open full screen" }).click();
  const viewer = page.getByRole("dialog", { name: "sunset-photo.svg" });
  await expect(viewer).toBeVisible();
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toHaveCount(0);

  // Expanding Details reveals full metadata on demand.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("image/svg+xml")).toBeVisible();
});

test("mobile compact JSON file fills the pane without redundant File Name chrome", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await uploadAndOpenOnMobile(page, {
    buffer: Buffer.from(LONG_JSON),
    mimeType: "application/json",
    name: "settings.json",
  });

  const view = page.locator(".json-file-content-view");
  await expect(view).toContainText("zebra-value", { timeout: 30_000 });
  await expect(page.getByText("File Name")).toHaveCount(0);
  await expect(page.getByText("Content", { exact: true })).toHaveCount(0);

  const mainBox = await boxOf(page.locator(".routed-pane-main"));
  const viewBox = await boxOf(view);
  expect(viewBox.x).toBeCloseTo(mainBox.x, 0);
  expect(viewBox.width).toBeCloseTo(mainBox.width, 0);
  expect(viewBox.height / mainBox.height).toBeGreaterThan(0.8);

  // Header Find toggle searches inside the JSON content.
  const header = page.locator(".explorer-document-header");
  await header.getByRole("button", { name: "Find", exact: true }).click();
  const findInput = page.getByRole("searchbox", { name: "Find text" });
  await findInput.fill("zebra");
  await expect(page.getByText("1 of 1")).toBeVisible();
  await findInput.press("Escape");

  // Edit exposes the File Name input and full-height JSON editor.
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByLabel("JSON file name")).toHaveValue("settings.json");
  const editorBox = await boxOf(page.getByLabel("JSON content"));
  expect(editorBox.height).toBeGreaterThan(mainBox.height * 0.65);
});

test("mobile compact text and audio files keep Details collapsed at the foot", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await uploadAndOpenOnMobile(page, longXml("feed.xml"));

  const textPreview = page.locator(".file-document-text-preview");
  await expect(textPreview).toContainText("<entry>1</entry>", {
    timeout: 20_000,
  });
  const textToggle = page.getByRole("button", { name: /Details/u });
  await expect(textToggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("application/xml")).toHaveCount(0);

  const mainBox = await boxOf(page.locator(".routed-pane-main"));
  const previewBox = await boxOf(page.getByLabel("File preview"));
  expect(previewBox.height / mainBox.height).toBeGreaterThan(0.75);

  // Text files keep the header Find toggle so prose stays searchable.
  await page
    .locator(".explorer-document-header")
    .getByRole("button", { name: "Find", exact: true })
    .click();
  const findInput = page.getByRole("searchbox", { name: "Find text" });
  await findInput.fill("<entry>1</entry>");
  await expect(page.getByText("1 of 1")).toBeVisible();
  await findInput.press("Escape");

  // Audio keeps the player playable above the collapsed Details bar without Find.
  await uploadAndOpenOnMobile(page, silentSound("harbor-bell.wav"));
  await expectPlays(page.getByLabel("harbor-bell.wav", { exact: true }));
  await expect(
    page
      .locator(".explorer-document-header")
      .getByRole("button", { name: "Find", exact: true }),
  ).toHaveCount(0);
  const audioToggle = page.getByRole("button", { name: /Details/u });
  await expect(audioToggle).toHaveAttribute("aria-expanded", "false");
  await expect(audioToggle).toContainText(/Audio · /u);
  const audioDetailsBox = await boxOf(page.locator(".file-document-details"));
  expect(audioDetailsBox.height).toBeLessThanOrEqual(64);
  expect(audioDetailsBox.y + audioDetailsBox.height).toBeCloseTo(
    mainBox.y + mainBox.height,
    0,
  );
});
