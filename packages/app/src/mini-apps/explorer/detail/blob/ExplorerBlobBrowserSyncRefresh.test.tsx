import { afterEach, expect, test } from "bun:test";
import type {
  BlobBytes,
  BlobInfo,
  BlobInfoDocumentReference,
  BlobStore,
} from "@tearleads/client-sdk";
import {
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { ExplorerBlobBrowserPanel } from "./ExplorerBlobBrowserPanel";

afterEach(cleanup);

function createReference(
  overrides: Partial<BlobInfoDocumentReference> = {},
): BlobInfoDocumentReference {
  return {
    attachmentKind: "local",
    blobId: "blob-image",
    byteLength: 3,
    containerId: "container-1",
    createdAt: null,
    documentId: "document-1",
    documentKind: "note",
    documentTitle: "Initial Note",
    localId: "local-document-1",
    mimeType: "image/png",
    name: "photo.png",
    slotId: "slot-1",
    storageKey: "storage-image",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  };
}

function createBlobRow(overrides: Partial<BlobInfo> = {}): BlobInfo {
  return {
    blobId: "blob-image",
    byteLength: 3,
    createdAt: null,
    documentCount: 1,
    key: "blob:blob-image",
    mimeType: "image/png",
    name: "photo.png",
    organizationId: null,
    referenceCount: 1,
    references: [createReference()],
    storageKey: "storage-image",
    updatedAt: "2026-05-17T00:00:00.000Z",
    ...overrides,
  };
}

function createBlobStore(overrides: Partial<BlobStore> = {}): BlobStore {
  return {
    deleteBytes: async () => undefined,
    openByteSource: async () => null,
    readBytes: async () => new Uint8Array([1, 2, 3]) as BlobBytes,
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
    ...overrides,
  };
}

function ToolbarActionObserver(params: {
  onActions: (
    actions: ReadonlyArray<{ disabled?: boolean | undefined; id: string }>,
  ) => void;
}) {
  const actions = useWindowTitleBarActions();
  params.onActions(actions);

  return (
    <div aria-label="Toolbar" role="toolbar">
      {actions.map((action) => (
        <button
          aria-label={action.label}
          disabled={action.disabled}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

test("sync refreshes do not reload or flicker an active blob detail preview or close its viewer", async () => {
  const readKeys: string[] = [];
  const revokedUrls: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke.call(URL, url);
  };

  try {
    const blobStore = createBlobStore({
      readBytes: async (storageKey) => {
        readKeys.push(storageKey);
        return new Uint8Array([1, 2, 3]) as BlobBytes;
      },
    });
    let latestActions: ReadonlyArray<{
      disabled?: boolean | undefined;
      id: string;
    }> = [];
    const onActions = (
      actions: ReadonlyArray<{ disabled?: boolean | undefined; id: string }>,
    ) => {
      latestActions = actions;
    };

    const initialRow = createBlobRow();
    const renderTree = (
      loadBlobInfo: () => Promise<{ rows: BlobInfo[]; totalCount: number }>,
    ) => (
      <WindowMenuProvider>
        <ExplorerBlobBrowserPanel
          blobStore={blobStore}
          loadBlobInfo={loadBlobInfo}
          nodes={[]}
          online={true}
          onCancelBlobPick={() => undefined}
          openDocumentInfoRoute={() => undefined}
          route={{ blobId: null, storageKey: null }}
          selectDocumentProjection={() => undefined}
        />
        <ToolbarActionObserver onActions={onActions} />
      </WindowMenuProvider>
    );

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
    const unchangedRefresh = createBlobRow();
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
    const updatedRow = createBlobRow({
      documentCount: 2,
      referenceCount: 2,
      references: [
        createReference(),
        createReference({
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
    URL.revokeObjectURL = originalRevoke;
  }
});

test("route-selected blob detail stays stable across sync refreshes and reloads when switching blobs", async () => {
  const readKeys: string[] = [];
  const revokedUrls: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke.call(URL, url);
  };

  try {
    const blobStore = createBlobStore({
      readBytes: async (storageKey) => {
        readKeys.push(storageKey);
        return new Uint8Array([4, 5, 6]) as BlobBytes;
      },
    });
    const firstBlob = createBlobRow();
    const secondBlob = createBlobRow({
      blobId: "blob-other",
      key: "blob:blob-other",
      name: "other.png",
      storageKey: "storage-other",
    });
    const renderTree = (
      route: { blobId: string | null; storageKey: string | null },
      rows: BlobInfo[],
    ) => (
      <ExplorerBlobBrowserPanel
        blobStore={blobStore}
        loadBlobInfo={async () => ({ rows, totalCount: rows.length })}
        nodes={[]}
        online={true}
        onCancelBlobPick={() => undefined}
        openDocumentInfoRoute={() => undefined}
        route={route}
        selectDocumentProjection={() => undefined}
      />
    );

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
        createBlobRow({ updatedAt: "2026-05-17T00:10:00.000Z" }),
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
    URL.revokeObjectURL = originalRevoke;
  }
});

test("sync refreshes do not cancel an in-flight download or clear its message on blob detail", async () => {
  let resolveDownloadRead: ((value: BlobBytes | null) => void) | null = null;
  let readCount = 0;
  const blobStore = createBlobStore({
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

  const renderTree = (rows: BlobInfo[]) => (
    <WindowMenuProvider>
      <ExplorerBlobBrowserPanel
        blobStore={blobStore}
        loadBlobInfo={async () => ({ rows, totalCount: rows.length })}
        nodes={[]}
        online={true}
        onCancelBlobPick={() => undefined}
        openDocumentInfoRoute={() => undefined}
        route={{ blobId: "blob-image", storageKey: null }}
        selectDocumentProjection={() => undefined}
      />
      <ToolbarActionObserver onActions={() => undefined} />
    </WindowMenuProvider>
  );

  const view = render(renderTree([createBlobRow()]));
  await view.findByAltText("photo.png");

  fireEvent.click(view.getByRole("button", { name: "Download" }));

  // Trigger a sync refresh with updated metadata while the download read is pending.
  view.rerender(
    renderTree([createBlobRow({ updatedAt: "2026-05-17T00:20:00.000Z" })]),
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
    renderTree([createBlobRow({ updatedAt: "2026-05-17T00:25:00.000Z" })]),
  );
  await act(async () => Promise.resolve());
  expect(view.getByText("Local bytes are unavailable.")).toBeTruthy();
});

test("missing blob detail preview recovers when sync hydrates bytes under the same storageKey", async () => {
  const revokedUrls: string[] = [];
  const originalRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url: string) => {
    revokedUrls.push(url);
    originalRevoke.call(URL, url);
  };

  try {
    let availableBytes: BlobBytes | null = null;
    let readCount = 0;
    const blobStore = createBlobStore({
      readBytes: async () => {
        readCount += 1;
        return availableBytes;
      },
    });
    const renderTree = () => (
      <WindowMenuProvider>
        <ExplorerBlobBrowserPanel
          blobStore={blobStore}
          loadBlobInfo={async () => ({
            rows: [createBlobRow()],
            totalCount: 1,
          })}
          nodes={[]}
          online={true}
          onCancelBlobPick={() => undefined}
          openDocumentInfoRoute={() => undefined}
          route={{ blobId: "blob-image", storageKey: null }}
          selectDocumentProjection={() => undefined}
        />
        <ToolbarActionObserver onActions={() => undefined} />
      </WindowMenuProvider>
    );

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
    URL.revokeObjectURL = originalRevoke;
  }
});
