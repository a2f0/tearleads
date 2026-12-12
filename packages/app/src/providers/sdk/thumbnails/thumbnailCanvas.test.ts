import { expect, test } from "bun:test";
import { encodeThumbnails, scaledThumbnailSize } from "./thumbnailCanvas";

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

test("a canvas the browser will not give throws, so a later pass retries", async () => {
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = () => null;
  try {
    await expect(
      encodeThumbnails({
        edges: [192],
        height: 10,
        source: document.createElement("canvas"),
        width: 10,
      }),
    ).rejects.toMatchObject({
      message: "No 2D canvas for a thumbnail.",
      name: "ThumbnailCanvasUnavailable",
    });
  } finally {
    HTMLCanvasElement.prototype.getContext = original;
  }
});

test("sizes the browser encoded differently throw rather than record the file", async () => {
  const types = ["image/webp", "image/png"];
  const original = {
    getContext: HTMLCanvasElement.prototype.getContext,
    toBlob: HTMLCanvasElement.prototype.toBlob,
  };
  HTMLCanvasElement.prototype.getContext = (() => ({
    drawImage: () => undefined,
    imageSmoothingQuality: "low",
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = (callback) => {
    callback(new Blob([new Uint8Array([1])], { type: types.shift() ?? "" }));
  };
  try {
    await expect(
      encodeThumbnails({
        edges: [192, 640],
        height: 10,
        source: document.createElement("canvas"),
        width: 10,
      }),
    ).rejects.toMatchObject({ name: "ThumbnailEncodingsDiffer" });
  } finally {
    HTMLCanvasElement.prototype.getContext = original.getContext;
    HTMLCanvasElement.prototype.toBlob = original.toBlob;
  }
});

test("a canvas the browser will not encode throws, naming the failure", async () => {
  const original = {
    getContext: HTMLCanvasElement.prototype.getContext,
    toBlob: HTMLCanvasElement.prototype.toBlob,
  };
  HTMLCanvasElement.prototype.getContext = (() => ({
    drawImage: () => undefined,
    imageSmoothingQuality: "low",
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = (callback) => callback(null);
  try {
    await expect(
      encodeThumbnails({
        edges: [192],
        height: 10,
        source: document.createElement("canvas"),
        width: 10,
      }),
    ).rejects.toMatchObject({ name: "ThumbnailCanvasNotEncoded" });
  } finally {
    HTMLCanvasElement.prototype.getContext = original.getContext;
    HTMLCanvasElement.prototype.toBlob = original.toBlob;
  }
});
