import { afterEach, expect, spyOn, test } from "bun:test";
import type { BlobInfo, BlobStore } from "@tearleads/client-sdk";
import {
  cleanup,
  render as renderDom,
  renderHook,
  waitFor,
} from "@testing-library/react";
import type { CachedThumbnailUrl } from "../../../../providers/sdk/thumbnails/useCachedThumbnailUrl";
import { BlobThumbnail, blobThumbnailImageClassName } from "./blobInfoCells";
import * as blobPreview from "./blobPreview";
import { useBlobThumbnailUrlFrom } from "./blobPreview";

afterEach(cleanup);

function blob(mimeType: string, byteLength = 10): BlobInfo {
  return {
    blobId: "blob-1",
    byteLength,
    createdAt: null,
    documentCount: 1,
    key: "blob:blob-1",
    mimeType,
    name: "file",
    organizationId: null,
    referenceCount: 0,
    references: [],
    storageKey: "storage-1",
    updatedAt: "2026-12-11T00:00:00.000Z",
  };
}

function recordingStore() {
  const reads: string[] = [];
  const store: BlobStore = {
    deleteBytes: async () => undefined,
    openByteSource: async () => null,
    readBytes: async (storageKey) => {
      reads.push(storageKey);
      return new Uint8Array([1, 2, 3]);
    },
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
  };
  return { reads, store };
}

const READY: CachedThumbnailUrl = { status: "ready", url: "blob:cached" };
const LOADING: CachedThumbnailUrl = { status: "loading", url: null };
const ABSENT: CachedThumbnailUrl = { status: "absent", url: null };

function render(info: BlobInfo, cached: CachedThumbnailUrl, store: BlobStore) {
  return renderHook(() =>
    useBlobThumbnailUrlFrom({ blob: info, blobStore: store, cached }),
  );
}

test("a cached thumbnail wins, for a PDF as for an image", async () => {
  const { reads, store } = recordingStore();
  expect(render(blob("application/pdf"), READY, store).result.current).toBe(
    "blob:cached",
  );
  expect(render(blob("image/png"), READY, store).result.current).toBe(
    "blob:cached",
  );
  await Promise.resolve();
  expect(reads).toEqual([]);
});

test("nothing shows, and nothing is read, while the cache is still reading", async () => {
  const { reads, store } = recordingStore();
  expect(render(blob("image/png"), LOADING, store).result.current).toBeNull();
  await Promise.resolve();
  expect(reads).toEqual([]);
});

test("without a thumbnail a small image shows its own bytes", async () => {
  const { reads, store } = recordingStore();
  const view = render(blob("image/png"), ABSENT, store);
  await waitFor(() => expect(view.result.current).toStartWith("blob:"));
  expect(reads).toEqual(["storage-1"]);
});

test("without a thumbnail a PDF or a large image keeps its icon", async () => {
  const { reads, store } = recordingStore();
  expect(render(blob("application/pdf"), ABSENT, store).result.current).toBe(
    null,
  );
  expect(
    render(blob("image/png", 50 * 1024 * 1024), ABSENT, store).result.current,
  ).toBeNull();
  await Promise.resolve();
  expect(reads).toEqual([]);
});

test("PDF thumbnails add the top-aligned PDF modifier class while image thumbnails do not", () => {
  expect(blobThumbnailImageClassName("application/pdf")).toBe(
    "explorer-blob-browser-thumb-image explorer-blob-browser-thumb-image--pdf",
  );
  expect(blobThumbnailImageClassName("application/pdf; charset=utf-8")).toBe(
    "explorer-blob-browser-thumb-image explorer-blob-browser-thumb-image--pdf",
  );
  expect(blobThumbnailImageClassName("image/png")).toBe(
    "explorer-blob-browser-thumb-image",
  );

  const spy = spyOn(blobPreview, "useBlobThumbnailUrl").mockReturnValue(
    "blob:pdf-thumb",
  );
  try {
    const { store } = recordingStore();
    const pdfView = renderDom(
      <BlobThumbnail blob={blob("application/pdf")} blobStore={store} />,
    );
    expect(pdfView.container.querySelector("img")?.className).toBe(
      "explorer-blob-browser-thumb-image explorer-blob-browser-thumb-image--pdf",
    );
    pdfView.unmount();

    const imgView = renderDom(
      <BlobThumbnail blob={blob("image/png")} blobStore={store} />,
    );
    expect(imgView.container.querySelector("img")?.className).toBe(
      "explorer-blob-browser-thumb-image",
    );
  } finally {
    spy.mockRestore();
  }
});
