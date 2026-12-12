import { expect, test } from "bun:test";
import {
  type BlobThumbnailRenderRequest,
  createBlobByteSource,
} from "@tearleads/client-sdk";
import {
  createAppThumbnailRenderer,
  type ThumbnailDrawers,
} from "./appThumbnailRenderer";

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
]);
const PDF = new TextEncoder().encode("%PDF-1.7\n%body");
const SVG = new TextEncoder().encode("<svg></svg>");
const RENDERED = { images: [new Uint8Array([7])], mimeType: "image/webp" };

function recordingDrawers() {
  const calls: Array<{ bytes: number[]; kind: string; mimeType: string }> = [];
  const drawers: ThumbnailDrawers = {
    image: async ({ bytes, mimeType }) => {
      calls.push({ bytes: [...bytes], kind: "image", mimeType });
      return RENDERED;
    },
    pdf: async ({ bytes, mimeType }) => {
      calls.push({ bytes: [...bytes], kind: "pdf", mimeType });
      return RENDERED;
    },
  };
  return { calls, drawers };
}

function request(
  bytes: Uint8Array,
  mimeType: string,
  signal?: AbortSignal,
): BlobThumbnailRenderRequest {
  return {
    edges: [192, 640],
    mimeType,
    signal,
    source: createBlobByteSource(Uint8Array.from(bytes)),
  };
}

test("a source is drawn only when its bytes match its declared type", async () => {
  const { calls, drawers } = recordingDrawers();
  const renderer = createAppThumbnailRenderer(drawers);
  if (!renderer) throw new Error("expected a renderer");

  expect(await renderer.render(request(PNG, "image/png"))).toEqual(RENDERED);
  expect(await renderer.render(request(PDF, "application/pdf"))).toEqual(
    RENDERED,
  );
  // Each mismatch is a sharer's claim the bytes do not back.
  for (const [bytes, declared] of [
    [SVG, "image/png"],
    [PDF, "image/png"],
    [PNG, "application/pdf"],
  ] as const)
    expect(await renderer.render(request(bytes, declared))).toEqual({
      refused: "mismatched-type",
    });

  expect(calls).toEqual([
    { bytes: [...PNG], kind: "image", mimeType: "image/png" },
    { bytes: [...PDF], kind: "pdf", mimeType: "application/pdf" },
  ]);
});

test("the decoder is given the sniffed format, not the declared one", async () => {
  const { calls, drawers } = recordingDrawers();
  const renderer = createAppThumbnailRenderer(drawers);
  await renderer?.render(request(PNG, "image/jpeg"));
  expect(calls.map((call) => call.mimeType)).toEqual(["image/png"]);
});

test("a cancelled request stops before reading the whole source", async () => {
  const { calls, drawers } = recordingDrawers();
  const renderer = createAppThumbnailRenderer(drawers);
  const controller = new AbortController();
  const reads: Array<[number, number]> = [];
  const inner = createBlobByteSource(Uint8Array.from(PNG));
  const source = {
    byteLength: inner.byteLength,
    read: (offset: number, length: number) => {
      reads.push([offset, length]);
      // Cancelled while the head is read.
      controller.abort();
      return inner.read(offset, length);
    },
  };
  expect(
    await renderer?.render({
      edges: [192],
      mimeType: "image/png",
      signal: controller.signal,
      source,
    }),
  ).toBeNull();
  expect(reads).toEqual([[0, PNG.byteLength]]);
  expect(calls).toEqual([]);
});

test("only a page that can decode images gets the browser renderer", () => {
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "createImageBitmap",
  );
  try {
    Reflect.deleteProperty(globalThis, "createImageBitmap");
    expect(createAppThumbnailRenderer()).toBeUndefined();
    Object.defineProperty(globalThis, "createImageBitmap", {
      configurable: true,
      value: async () => {
        throw new Error("not decoded in this test");
      },
    });
    expect(createAppThumbnailRenderer()).toBeDefined();
  } finally {
    Reflect.deleteProperty(globalThis, "createImageBitmap");
    if (original)
      Object.defineProperty(globalThis, "createImageBitmap", original);
  }
});
