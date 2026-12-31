import type { Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { attachToNewNote } from "../notes/noteAttachments";
import { twoPagePdf } from "../pdfFixtures";

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected a rendered box.");
  }
  return box;
}

async function switchView(page: Page, name: string) {
  await page.getByRole("button", { name, exact: true }).click();
}

async function attachThumbnailToNewNote(page: Page) {
  await attachToNewNote(page, {
    name: "thumbnail.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="60"><rect width="90" height="60"/></svg>',
    ),
  });
}

// Large rows: the thumbnail grows, and its row is exactly one pitch tall, so
// the rows stay in step with the scroll spacers.
async function expectLargeRows(image: Locator, smallWidth: number) {
  await expect
    .poll(async () => (await image.boundingBox())?.width ?? 0)
    .toBeGreaterThan(smallWidth * 1.5);
  const geometry = await image.evaluate((img) => {
    const row = img.closest("tr");
    if (!row) throw new Error("Missing blob row");
    return {
      height: row.getBoundingClientRect().height,
      pitch: Number.parseFloat(
        getComputedStyle(row).getPropertyValue("--mini-app-virtual-row-height"),
      ),
    };
  });
  expect(geometry.height).toBeCloseTo(geometry.pitch, 0);
}

// The larger thumbnail widens only its own column: MIME keeps its width.
async function expectMimeColumnNotStretched(table: Locator) {
  const mime = await boxOf(
    table.getByRole("columnheader", { name: "MIME", exact: true }),
  );
  const size = await boxOf(
    table.getByRole("columnheader", { name: "Size", exact: true }),
  );
  expect(size.x - mime.x).toBeLessThanOrEqual(200);
}

// Grid: fixed-height tiles, each a square visual over the blob's name, with
// the image filling the square.
async function expectGridTile(grid: Locator) {
  const tile = grid.locator(".mini-app-item-tile").first();
  await expect(tile).toContainText("thumbnail.svg");
  const tileBox = await boxOf(tile);
  const visual = await boxOf(tile.locator(".mini-app-item-tile-visual"));
  const tileImage = await boxOf(
    tile.locator(".explorer-blob-browser-thumb-image"),
  );
  expect(tileBox.height).toBeCloseTo(128, 0);
  expect(visual.width).toBeGreaterThanOrEqual(48);
  expect(visual.height).toBeCloseTo(visual.width, 0);
  expect(tileImage.width).toBeCloseTo(visual.width, 0);
  expect(tileImage.height).toBeCloseTo(visual.height, 0);
}

test("the blob list switches between small rows, large rows, and a grid without losing row alignment", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await attachThumbnailToNewNote(page);
  await page.goto("/app/explorer/blobs");

  const table = page.getByRole("table", { name: "Blob Browser" });
  const grid = page.getByRole("list", { name: "Blob Browser" });
  const image = table.locator(".explorer-blob-browser-thumb-image").first();
  await expect(image).toBeVisible();
  // The view switch is the toolbar's only list control: the checkbox it
  // replaced and the hub's Sync shortcut are both gone.
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Sync", exact: true }),
  ).toHaveCount(0);

  for (const width of [390, 1440]) {
    const wide = width === 1440;
    await page.setViewportSize({ width, height: 844 });
    await expect(
      table.getByRole("columnheader", { name: "MIME", exact: true }),
    ).toHaveCount(wide ? 1 : 0);
    const small = await boxOf(image);

    await switchView(page, "Switch to large rows");
    await expectLargeRows(image, small.width);
    if (wide) {
      await expectMimeColumnNotStretched(table);
    }

    await switchView(page, "Switch to grid");
    await expect(grid).toBeVisible();
    await expect(table).toHaveCount(0);
    await expectGridTile(grid);
    if (wide) {
      // The choice survives a reload.
      await page.reload();
      await expect(grid).toBeVisible({ timeout: 30_000 });
    }

    await switchView(page, "Switch to small rows");
    await expect
      .poll(async () => (await image.boundingBox())?.width)
      .toBe(small.width);
  }
});

// The PDF viewer lays its pages out absolutely, so it shows nothing unless its
// host gives it a definite height. Measure the drawn boxes: the frame must hand
// the viewer a fixed-height box with no padding or scrollbar of its own, and
// the page area must fill what the viewer's toolbar leaves.
test("a PDF blob previews inline at a fixed height in its detail", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await attachToNewNote(page, {
    name: "reference.pdf",
    mimeType: "application/pdf",
    buffer: twoPagePdf(),
  });
  await page.goto("/app/explorer/blobs");
  await page
    .getByRole("table", { name: "Blob Browser" })
    .locator("tbody tr")
    .filter({ hasText: "reference.pdf" })
    .getByRole("button")
    .first()
    .click();

  const preview = page.locator(".explorer-blob-preview-pdf");
  await expect(preview.locator(".pdfViewer .page")).toHaveCount(2);
  await expect(preview.locator(".pdfViewer canvas").first()).toBeVisible();
  await expect(preview.locator(".textLayer").first()).toContainText("Page One");
  await expect(preview.getByText("1 / 2")).toBeVisible();

  const frame = page.locator(".explorer-blob-preview-frame");
  const geometry = await frame.evaluate((element) => ({
    clientHeight: element.clientHeight,
    padding: getComputedStyle(element).paddingTop,
    rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
    scrollHeight: element.scrollHeight,
  }));
  expect(geometry.padding).toBe("0px");
  expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight);

  const frameBox = await boxOf(frame);
  const widget = await boxOf(preview.locator(".file-document-pdf-widget"));
  const toolbar = await boxOf(preview.locator(".file-document-pdf-toolbar"));
  const pages = await boxOf(preview.locator(".file-document-pdf-pages"));
  // min(32rem, 70vh): the 844px-tall viewport leaves the 32rem cap in charge.
  expect(widget.height).toBeCloseTo(32 * geometry.rem, 0);
  expect(frameBox.width - widget.width).toBeLessThanOrEqual(2);
  expect(pages.width).toBeCloseTo(widget.width, 0);
  expect(pages.height).toBeCloseTo(widget.height - toolbar.height, 0);
});

// Clicking a button whose visual swaps asynchronously (e.g. a file-type icon
// replaced by a freshly drawn thumbnail between mousedown and mouseup) must
// still fire click on the button instead of dropping it on the detached
// mousedown target.
async function clickWhileVisualSwaps(page: Page, visual: Locator) {
  const box = await boxOf(visual);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await visual.evaluate((container) => {
    const replacement = document.createElement("span");
    replacement.style.display = "block";
    replacement.style.width = "100%";
    replacement.style.height = "100%";
    container.replaceChildren(replacement);
  });
  await page.mouse.up();
}

test("clicking a thumbnail button still opens it if the visual swaps mid-press", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await attachThumbnailToNewNote(page);

  const noteTile = page.getByRole("button", { name: "Open thumbnail.svg" });
  await expect(
    noteTile.locator(".note-document-attachment-thumb-image"),
  ).toBeVisible();
  await clickWhileVisualSwaps(
    page,
    noteTile.locator(".note-document-attachment-thumb"),
  );
  await expect(page.getByRole("dialog")).toBeVisible();

  await page.goto("/app/explorer/blobs");
  const button = page
    .getByRole("table", { name: "Blob Browser" })
    .locator("tbody tr")
    .filter({ hasText: "thumbnail.svg" })
    .getByRole("button")
    .first();
  await expect(
    button.locator(".explorer-blob-browser-thumb-image"),
  ).toBeVisible();

  await clickWhileVisualSwaps(page, button.locator(".mini-app-item-thumb"));

  await expect(
    page.getByRole("table", { name: "Document Links" }),
  ).toBeVisible();
});
