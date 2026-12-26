import { expect, type Locator, type Page } from "@playwright/test";
import type { DocumentExpectation } from "./continuity";
import { assertImagesDecoded } from "./imageReadiness";

type OpenDetail = (scope: Page | Locator) => Promise<void>;

// Explorer virtualizes long folder tables; scroll the virtual frame until the
// requested row mounts instead of assuming every item fits in the first window.
export async function scrollToExplorerRow(
  scope: Page | Locator,
  row: Locator,
): Promise<void> {
  await expect(scope.locator(".explorer-item-row-button").first()).toBeVisible({
    timeout: 20_000,
  });
  if ((await row.count()) > 0) return;

  const frame = scope.locator(".mini-app-table-frame--virtual").first();
  if ((await frame.count()) === 0) return;

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await frame.evaluate((el) => {
      el.scrollTop = 0;
    });
    await frame.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (let step = 0; step < 60; step += 1) {
      if ((await row.count()) > 0) return;
      const moved = await frame.evaluate((el) => {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (el.scrollTop >= maxTop) return false;
        const delta = Math.max(120, Math.floor(el.clientHeight * 0.7));
        el.scrollTop = Math.min(maxTop, el.scrollTop + delta);
        return true;
      });
      if (!moved) break;
      await frame.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    if ((await row.count()) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function openExplorerDocument(
  scope: Page | Locator,
  title: string,
): Promise<void> {
  const row = scope.locator(".explorer-item-row-button", { hasText: title });
  await scrollToExplorerRow(scope, row);
  await expect(row).toHaveCount(1, { timeout: 20_000 });
  await row.click();
}

export function openDocumentDetail(expected: DocumentExpectation): OpenDetail {
  return async (scope) => {
    await openExplorerDocument(scope, expected.title);
    await assertImagesDecoded(
      scope.locator("img.structured-document-slot-preview-image"),
      expected.imageCount,
    );
  };
}

export function openDocumentImage(
  expected: DocumentExpectation,
  label: string,
): OpenDetail {
  return async (scope) => {
    await openDocumentDetail(expected)(scope);
    await scope
      .getByRole("button", { name: `Open ${label}`, exact: true })
      .click();
    await assertImagesDecoded(
      scope.locator("img.explorer-blob-preview-media"),
      1,
    );
    await scope.locator(".explorer-blob-preview-open").click();
    const image = scope.locator("img.mini-app-image-viewer-image");
    await expect(image).toBeVisible();
    await assertImagesDecoded(image, 1);
  };
}
