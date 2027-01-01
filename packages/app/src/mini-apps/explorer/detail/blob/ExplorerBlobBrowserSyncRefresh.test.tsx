import { afterEach, expect, test } from "bun:test";
import type {
  BlobBytes,
  BlobInfo,
  BlobInfoDocumentReference,
} from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createTestBlobReference,
  createTestBlobRow,
} from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  createBlobBrowserElement,
  createTestBlobStore,
  createWindowedBlobBrowserTree,
} from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";
import { recordObjectUrlRevokes } from "../../../../../test/helpers/objectUrlRecorder";

afterEach(cleanup);

function createPhotoReference(
  overrides: Partial<BlobInfoDocumentReference> = {},
): BlobInfoDocumentReference {
  return createTestBlobReference({
    blobId: "blob-image",
    byteLength: 3,
    documentTitle: "Initial Note",
    mimeType: "image/png",
    name: "photo.png",
    storageKey: "storage-image",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  });
}

function createPhotoBlobRow(overrides: Partial<BlobInfo> = {}): BlobInfo {
  return createTestBlobRow({
    blobId: "blob-image",
    byteLength: 3,
    mimeType: "image/png",
    name: "photo.png",
    referenceCount: 1,
    references: [createPhotoReference()],
    storageKey: "storage-image",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  });
}

test("sync refreshes do not reload or flicker an active blob detail preview or close its viewer", async () => {
  const readKeys: string[] = [];
  const { restore, revokedUrls } = recordObjectUrlRevokes();

  try {
    const blobStore = createTestBlobStore({
      readBytes: async (storageKey) => {
        readKeys.push(storageKey);
        return new Uint8Array([1, 2, 3]) as BlobBytes;
      },
    });
    let latestActions: ReadonlyArray<{
      disabled?: boolean | undefined;
      id: string;
    }> = [];

    const initialRow = createPhotoBlobRow();
    const renderTree = (
      loadBlobInfo: () => Promise<{ rows: BlobInfo[]; totalCount: number }>,
    ) =>
      createWindowedBlobBrowserTree({
        blobStore,
        loadBlobInfo,
        onToolbarActions: (actions) => {
          latestActions = actions;
        },
        withToolbarObserver: true,
      });

    const view = render(
      renderTree(async () => ({ rows: [initialRow], totalCount: 1 })),
    );

    // Open the blob from the list screen into the detail screen.
    fireEvent.click(await view.findByRole("button", { name: "blob-image" }));
    const image = (await view.findByAltText("photo.png")) as HTMLImageElement;
    const initialSrc = image.getAttribute("src");
    expect(initialSrc?.startsWith("blob:")).toBe(true);

    const openButton = view.getByRole("button", {
      name: "Open",
    }) as HTMLButtonElement;
    await waitFor(() => expect(openButton.disabled).toBe(false));
    const actionsBeforeSync = latestActions;

    // Open the full-screen image viewer to verify sync refreshes do not dismiss it.
    fireEvent.click(openButton);
    const viewer = await view.findByRole("dialog");
    expect(within(viewer).getByAltText("photo.png").getAttribute("src")).toBe(
      initialSrc,
    );

    // Clear the initial list-thumbnail and detail-mount reads/revocations so
    // assertions below observe only activity caused by sync refreshes.
    readKeys.length = 0;
    revokedUrls.length = 0;

    // Simulate a sync refresh returning a freshly allocated identical BlobInfo.
    const unchangedRefresh = createPhotoBlobRow();
    let resolveUnchanged:
      | ((value: { rows: BlobInfo[]; totalCount: number }) => void)
      | undefined;
    view.rerender(
      renderTree(
        () =>
          new Promise((resolve) => {
            resolveUnchanged = resolve;
          }),
      ),
    );

    // While the refresh is in-flight, the preview must not flash "Loading...".
    expect(view.queryByText("Loading...")).toBeNull();
    expect(view.getByRole("dialog")).toBeTruthy();

    await act(async () => {
      resolveUnchanged?.({ rows: [unchangedRefresh], totalCount: 1 });
      await Promise.resolve();
    });

    expect(readKeys).toEqual([]);
    expect(revokedUrls).toEqual([]);
    expect(image.getAttribute("src")).toBe(initialSrc);
    expect(view.getByRole("dialog")).toBeTruthy();
    expect(latestActions).toBe(actionsBeforeSync);

    // Simulate a sync refresh where another document references the same blob.
    const updatedRow = createPhotoBlobRow({
      documentCount: 2,
      referenceCount: 2,
      references: [
        createPhotoReference(),
        createPhotoReference({
          documentId: "document-2",
          documentTitle: "Synced Note",
          localId: "local-document-2",
          slotId: "slot-2",
        }),
      ],
      updatedAt: "2026-05-17T00:05:00.000Z",
    });
    view.rerender(
      renderTree(async () => ({ rows: [updatedRow], totalCount: 1 })),
    );

    // Metadata and references update in place without tearing down the preview.
    expect(
      await view.findByRole("button", { name: "Synced Note" }),
    ).toBeTruthy();
    expect(view.queryByText("Loading...")).toBeNull();
    expect(readKeys).toEqual([]);
    expect(revokedUrls).toEqual([]);
    expect(image.getAttribute("src")).toBe(initialSrc);
    expect(view.getByRole("dialog")).toBeTruthy();
    expect(latestActions).toBe(actionsBeforeSync);
  } finally {
    restore();
  }
});

test("route-selected blob detail stays stable across sync refreshes and reloads when switching blobs", async () => {
  const readKeys: string[] = [];
  const { restore, revokedUrls } = recordObjectUrlRevokes();

  try {
    const blobStore = createTestBlobStore({
      readBytes: async (storageKey) => {
        readKeys.push(storageKey);
        return new Uint8Array([4, 5, 6]) as BlobBytes;
      },
    });
    const firstBlob = createPhotoBlobRow();
    const secondBlob = createPhotoBlobRow({
      blobId: "blob-other",
      key: "blob:blob-other",
      name: "other.png",
      storageKey: "storage-other",
    });
    const renderTree = (
      route: { blobId: string | null; storageKey: string | null },
      rows: BlobInfo[],
    ) => createBlobBrowserElement({ blobStore, route, rows });

    const view = render(
      renderTree({ blobId: "blob-image", storageKey: null }, [firstBlob]),
    );
    const image = (await view.findByAltText("photo.png")) as HTMLImageElement;
    const firstSrc = image.getAttribute("src");
    expect(firstSrc?.startsWith("blob:")).toBe(true);
    expect(readKeys).toEqual(["storage-image"]);

    // Rerender with a fresh loader & fresh BlobInfo for the same deep-linked blob.
    view.rerender(
      renderTree({ blobId: "blob-image", storageKey: null }, [
        createPhotoBlobRow({ updatedAt: "2026-05-17T00:10:00.000Z" }),
      ]),
    );
    await act(async () => Promise.resolve());

    expect(readKeys).toEqual(["storage-image"]);
    expect(revokedUrls).toEqual([]);
    expect(image.getAttribute("src")).toBe(firstSrc);

    // Navigating to a different blob revokes the first URL and reads the new one.
    view.rerender(
      renderTree({ blobId: "blob-other", storageKey: null }, [secondBlob]),
    );
    const otherImage = (await view.findByAltText(
      "other.png",
    )) as HTMLImageElement;
    expect(otherImage.getAttribute("src")).not.toBe(firstSrc);
    expect(readKeys).toContain("storage-other");
    expect(revokedUrls).toContain(firstSrc as string);
  } finally {
    restore();
  }
});

test("sync refreshes do not cancel an in-flight download or clear its message on blob detail", async () => {
  let resolveDownloadRead: ((value: BlobBytes | null) => void) | null = null;
  let readCount = 0;
  const blobStore = createTestBlobStore({
    readBytes: () => {
      readCount += 1;
      // First read is the preview; second read is the explicit Download click.
      if (readCount === 1) {
        return Promise.resolve(new Uint8Array([1, 2, 3]) as BlobBytes);
      }
      return new Promise<BlobBytes | null>((resolve) => {
        resolveDownloadRead = resolve;
      });
    },
  });

  const renderTree = (rows: BlobInfo[]) =>
    createWindowedBlobBrowserTree({
      blobStore,
      route: { blobId: "blob-image", storageKey: null },
      rows,
      withToolbarObserver: true,
    });

  const view = render(renderTree([createPhotoBlobRow()]));
  await view.findByAltText("photo.png");

  fireEvent.click(view.getByRole("button", { name: "Download" }));

  // Trigger a sync refresh with updated metadata while the download read is pending.
  view.rerender(
    renderTree([createPhotoBlobRow({ updatedAt: "2026-05-17T00:20:00.000Z" })]),
  );
  await act(async () => Promise.resolve());

  // When the download resolves missing, its status must still be surfaced.
  await act(async () => {
    resolveDownloadRead?.(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(view.getByText("Local bytes are unavailable.")).toBeTruthy();

  // Another sync refresh must not clear the message while on the same blob.
  view.rerender(
    renderTree([createPhotoBlobRow({ updatedAt: "2026-05-17T00:25:00.000Z" })]),
  );
  await act(async () => Promise.resolve());
  expect(view.getByText("Local bytes are unavailable.")).toBeTruthy();
});

test("missing blob detail preview recovers when sync hydrates bytes under the same storageKey", async () => {
  const { restore, revokedUrls } = recordObjectUrlRevokes();

  try {
    let availableBytes: BlobBytes | null = null;
    let readCount = 0;
    const blobStore = createTestBlobStore({
      readBytes: async () => {
        readCount += 1;
        return availableBytes;
      },
    });
    const renderTree = () =>
      createWindowedBlobBrowserTree({
        blobStore,
        route: { blobId: "blob-image", storageKey: null },
        rows: [createPhotoBlobRow()],
        withToolbarObserver: true,
      });

    const view = render(renderTree());
    await view.findByText("Local bytes are unavailable.");
    expect(readCount).toBe(1);
    expect(
      (view.getByRole("button", { name: "Open" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Hydration writes bytes under the same storageKey without changing BlobInfo fields.
    availableBytes = new Uint8Array([7, 8, 9]) as BlobBytes;
    view.rerender(renderTree());

    // Silent recovery must not flash "Loading..." before showing the image.
    expect(view.queryByText("Loading...")).toBeNull();
    const image = (await view.findByAltText("photo.png")) as HTMLImageElement;
    const recoveredSrc = image.getAttribute("src");
    expect(recoveredSrc?.startsWith("blob:")).toBe(true);
    expect(readCount).toBe(2);
    await waitFor(() =>
      expect(
        (view.getByRole("button", { name: "Open" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );

    // Once ready, subsequent sync refreshes do not re-read or revoke the preview.
    view.rerender(renderTree());
    await act(async () => Promise.resolve());
    expect(readCount).toBe(2);
    expect(revokedUrls).toEqual([]);
    expect(image.getAttribute("src")).toBe(recoveredSrc);

    // Unmounting revokes the recovered object URL.
    view.unmount();
    expect(revokedUrls).toEqual([recoveredSrc as string]);
  } finally {
    restore();
  }
});
