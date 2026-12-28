import { afterEach, expect, test } from "bun:test";
import type { BlobBytes, BlobInfo, BlobStore } from "@tearleads/client-sdk";
import { cleanup, render, waitFor } from "@testing-library/react";
import { RoutedBlobBrowser } from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";

afterEach(cleanup);

const PDF_BLOB: BlobInfo = {
  blobId: "blob-pdf",
  byteLength: 4,
  createdAt: null,
  documentCount: 1,
  key: "blob:blob-pdf",
  mimeType: "application/pdf",
  name: "paper.pdf",
  organizationId: null,
  referenceCount: 0,
  references: [],
  storageKey: "storage-pdf",
  updatedAt: "2026-05-17T00:00:00.000Z",
};

function createBlobStore(bytes: BlobBytes | null): BlobStore {
  return {
    deleteBytes: async () => undefined,
    openByteSource: async () => null,
    readBytes: async () => bytes,
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
  };
}

function renderPdfDetail(blobStore: BlobStore) {
  return render(
    <RoutedBlobBrowser
      blobStore={blobStore}
      loadBlobInfo={async () => ({ rows: [PDF_BLOB], totalCount: 1 })}
      nodes={[]}
      online={true}
      onCancelBlobPick={() => undefined}
      openDocumentInfoRoute={() => undefined}
      route={{ blobId: PDF_BLOB.blobId, storageKey: null }}
      selectDocumentProjection={() => undefined}
    />,
  );
}

test("a PDF blob's local bytes preview in the inline PDF viewer", async () => {
  const view = renderPdfDetail(
    createBlobStore(new Uint8Array([37, 80, 68, 70]) as BlobBytes),
  );

  await waitFor(() =>
    expect(
      view.container.querySelector(".explorer-blob-preview-pdf"),
    ).not.toBeNull(),
  );
  expect(view.queryByText("No inline preview for this blob.")).toBeNull();
});

test("a PDF blob without local bytes keeps the unavailable status", async () => {
  const view = renderPdfDetail(createBlobStore(null));

  await view.findByText("Local bytes are unavailable.");
  expect(view.container.querySelector(".explorer-blob-preview-pdf")).toBeNull();
});
