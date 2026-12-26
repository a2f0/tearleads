import { expect, type Locator } from "@playwright/test";

// Blob URLs resolve asynchronously. Require decoded pixels for every image.
export async function assertImagesDecoded(
  images: Locator,
  count: number,
): Promise<void> {
  await expect(images).toHaveCount(count, { timeout: 20_000 });
  for (let i = 0; i < count; i++) {
    await expect(images.nth(i)).toHaveJSProperty("complete", true);
    await expect(images.nth(i)).not.toHaveJSProperty("naturalWidth", 0);
  }
}

// Virtualized views mount a viewport-dependent number of thumbnails; wait for
// at least `minCount` images and require every mounted image to decode.
export async function assertAtLeastImagesDecoded(
  images: Locator,
  minCount: number,
): Promise<void> {
  await expect
    .poll(() => images.count(), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(minCount);
  await expect
    .poll(
      () =>
        images.evaluateAll(
          (elements, min) =>
            elements.length >= min &&
            elements.every(
              (el) =>
                el instanceof HTMLImageElement &&
                el.complete &&
                el.naturalWidth > 0,
            ),
          minCount,
        ),
      { timeout: 20_000 },
    )
    .toBe(true);
}
