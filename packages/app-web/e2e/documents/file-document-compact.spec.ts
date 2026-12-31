import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../appTest";
import {
  expectPlays,
  longXml,
  silentSound,
  uploadAndOpenExplorerFile,
} from "../mediaFixtures";
import type { AttachedFile } from "../notes/noteAttachments";
import { twoPagePdf } from "../pdfFixtures";

/*
 * On a phone (compact routed tier, 390×844), clicking into a PDF, photo, text,
 * audio, or JSON file gives the document content the screen instead of chewing
 * up half the viewport with a blob-browser stack of File Name / File Type /
 * Size rows.
 */

const MOBILE_VIEWPORT = { height: 844, width: 390 } as const;

const SAMPLE_PHOTO_FILE: AttachedFile = {
  buffer: Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900" viewBox="0 0 600 900">
  <rect width="600" height="900" fill="#2d6a4f"/>
  <circle cx="300" cy="360" r="140" fill="#f4a261"/>
</svg>`,
  ),
  mimeType: "image/svg+xml",
  name: "sunset-photo.svg",
};

const LONG_JSON_FILE: AttachedFile = {
  buffer: Buffer.from(
    JSON.stringify(
      Object.fromEntries(
        Array.from({ length: 60 }, (_, index) => [
          `setting_${index + 1}`,
          index === 3 ? "zebra-value" : `value-${index + 1}`,
        ]),
      ),
      null,
      2,
    ),
  ),
  mimeType: "application/json",
  name: "settings.json",
};

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Expected a rendered box.");
  return box;
}

async function uploadAndOpenOnMobile(
  page: Page,
  file: AttachedFile,
): Promise<void> {
  await page.setViewportSize(MOBILE_VIEWPORT);
  await page.goto("/app/explorer");
  await uploadAndOpenExplorerFile(page, page, file);
}

async function expectCollapsedDetailsStage(params: {
  readonly hiddenMimeType: string;
  readonly page: Page;
  readonly preview: Locator;
  readonly summaryPattern: RegExp;
}): Promise<Locator> {
  const { hiddenMimeType, page, preview, summaryPattern } = params;
  const toggle = page.getByRole("button", { name: /Details/u });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText(summaryPattern);
  await expect(page.getByText(hiddenMimeType)).toHaveCount(0);

  const mainBox = await boxOf(page.locator(".routed-pane-main"));
  const previewBox = await boxOf(preview);
  const detailsBox = await boxOf(page.locator(".file-document-details"));
  expect(previewBox.x).toBeCloseTo(mainBox.x, 0);
  expect(previewBox.width).toBeCloseTo(mainBox.width, 0);
  expect(previewBox.height / mainBox.height).toBeGreaterThan(0.75);
  expect(detailsBox.height).toBeLessThanOrEqual(64);
  expect(detailsBox.y).toBeCloseTo(previewBox.y + previewBox.height, 0);
  expect(detailsBox.y + detailsBox.height).toBeCloseTo(
    mainBox.y + mainBox.height,
    0,
  );
  return toggle;
}

async function expectHeaderFindMatch(
  page: Page,
  query: string,
  expectedCount: string,
): Promise<void> {
  await page
    .locator(".explorer-document-header")
    .getByRole("button", { name: "Find", exact: true })
    .click();
  const findInput = page.getByRole("searchbox", { name: "Find text" });
  await findInput.fill(query);
  await expect(page.getByText(expectedCount)).toBeVisible();
  await findInput.press("Escape");
  await expect(findInput).toHaveCount(0);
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

  const toggle = await expectCollapsedDetailsStage({
    hiddenMimeType: "application/pdf",
    page,
    preview,
    summaryPattern: /PDF · \d+ B/u,
  });
  await expectHeaderFindMatch(page, "Page", "1 of 2");

  // Expanding Details shows metadata while keeping the PDF visible above.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("application/pdf")).toBeVisible();
  expect((await boxOf(preview)).height).toBeGreaterThan(200);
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
  await uploadAndOpenOnMobile(page, SAMPLE_PHOTO_FILE);

  const preview = page.getByLabel("File preview");
  const image = preview.locator("img.file-document-media-preview");
  await expect(image).toBeVisible({ timeout: 30_000 });
  await expect(image).toHaveJSProperty("complete", true);
  await expect(
    page
      .locator(".explorer-document-header")
      .getByRole("button", { name: "Find", exact: true }),
  ).toHaveCount(0);

  const toggle = await expectCollapsedDetailsStage({
    hiddenMimeType: "image/svg+xml",
    page,
    preview,
    summaryPattern: /Image · .+ · 600 × 900/u,
  });

  // Tapping the photo still launches the full-screen zoomable viewer.
  await preview.getByRole("button", { name: "Open full screen" }).click();
  const viewer = page.getByRole("dialog", { name: "sunset-photo.svg" });
  await expect(viewer).toBeVisible();
  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("image/svg+xml")).toBeVisible();
});

test("mobile compact JSON file fills the pane without redundant File Name chrome", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await uploadAndOpenOnMobile(page, LONG_JSON_FILE);

  const view = page.locator(".json-file-content-view");
  await expect(view).toContainText("zebra-value", { timeout: 30_000 });
  await expect(page.getByText("File Name")).toHaveCount(0);
  await expect(page.getByText("Content", { exact: true })).toHaveCount(0);

  const mainBox = await boxOf(page.locator(".routed-pane-main"));
  const viewBox = await boxOf(view);
  expect(viewBox.x).toBeCloseTo(mainBox.x, 0);
  expect(viewBox.width).toBeCloseTo(mainBox.width, 0);
  expect(viewBox.height / mainBox.height).toBeGreaterThan(0.8);
  await expectHeaderFindMatch(page, "zebra", "1 of 1");

  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByLabel("JSON file name")).toHaveValue("settings.json");
  expect((await boxOf(page.getByLabel("JSON content"))).height).toBeGreaterThan(
    mainBox.height * 0.65,
  );
});

test("mobile compact text and audio files keep Details collapsed at the foot", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await uploadAndOpenOnMobile(page, longXml("feed.xml"));

  await expect(page.locator(".file-document-text-preview")).toContainText(
    "<entry>1</entry>",
    { timeout: 20_000 },
  );
  await expectCollapsedDetailsStage({
    hiddenMimeType: "application/xml",
    page,
    preview: page.getByLabel("File preview"),
    summaryPattern: /File · /u,
  });
  await expectHeaderFindMatch(page, "<entry>1</entry>", "1 of 1");

  await uploadAndOpenOnMobile(page, silentSound("harbor-bell.wav"));
  await expectPlays(page.getByLabel("harbor-bell.wav", { exact: true }));
  await expect(
    page
      .locator(".explorer-document-header")
      .getByRole("button", { name: "Find", exact: true }),
  ).toHaveCount(0);
  await expectCollapsedDetailsStage({
    hiddenMimeType: "audio/wav",
    page,
    preview: page.getByLabel("File preview"),
    summaryPattern: /Audio · /u,
  });
});
