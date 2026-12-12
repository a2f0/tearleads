import { expect, test } from "bun:test";
import { scaledThumbnailSize } from "./thumbnailCanvas";

test("a thumbnail fits its edge on the longest side", () => {
  expect(scaledThumbnailSize(4000, 3000, 192)).toEqual({
    height: 144,
    width: 192,
  });
  expect(scaledThumbnailSize(600, 1200, 640)).toEqual({
    height: 640,
    width: 320,
  });
});

test("a small source is never scaled up, and no side rounds to zero", () => {
  expect(scaledThumbnailSize(100, 80, 640)).toEqual({ height: 80, width: 100 });
  expect(scaledThumbnailSize(10_000, 1, 192)).toEqual({
    height: 1,
    width: 192,
  });
  expect(scaledThumbnailSize(0, 0, 192)).toEqual({ height: 1, width: 1 });
});
