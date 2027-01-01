import { afterEach, expect, test } from "bun:test";
import type { BlobBytes, BlobStore } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import { createTestBlobRow } from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  createBlobBrowserElement,
  createSequentialBlobRows,
  createTestBlobStore,
  DEFAULT_BLOB_PICK_TARGET,
  renderBlobBrowserPanel,
} from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";

afterEach(cleanup);

function renderBrowsePanel(blobStore: BlobStore) {
  return renderBlobBrowserPanel({
    blobStore,
    rows: createSequentialBlobRows(2),
    route: { blobId: null, storageKey: null },
  });
}

async function openRowContextMenu(view: RenderResult, blobLabel: string) {
  const rowButton = await view.findByRole("button", { name: blobLabel });
  const row = rowButton.closest("tr");
  expect(row).not.toBeNull();
  fireEvent.contextMenu(row as HTMLTableRowElement);
}

test.each([
  ["invoice.pdf", "invoice.pdf"],
  [null, "blob-1"],
] as const)(
  "right-click download uses the projected filename or blob ID (%s)",
  async (name, expected) => {
    const bytes = new Uint8Array([1, 2, 3]) as BlobBytes;
    const readKeys: string[] = [];
    const blobStore = createTestBlobStore({
      readBytes: async (storageKey) => {
        readKeys.push(storageKey);
        return bytes;
      },
    });

    // downloadBytesAsFile drives an anchor click; capture the download name it
    // would hand to the browser without triggering a real navigation.
    const downloads: string[] = [];
    const originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function click(
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    };

    try {
      const view = renderBlobBrowserPanel({
        blobStore,
        rows: [
          createTestBlobRow({
            name,
            blobId: "blob-1",
            storageKey: "storage-1",
            mimeType: "application/pdf",
          }),
        ],
      });
      await openRowContextMenu(view, "blob-1");
      fireEvent.click(await view.findByText("Download"));

      // Image rows also read their bytes to build a thumbnail, so assert the
      // download read is present rather than that it is the only read.
      await waitFor(() => expect(readKeys).toContain("storage-1"));
      expect(downloads).toEqual([expected]);
    } finally {
      HTMLAnchorElement.prototype.click = originalClick;
    }
  },
);

test("right-click download reports when local bytes are unavailable", async () => {
  const view = renderBrowsePanel(
    createTestBlobStore({ readBytes: async () => null }),
  );

  await openRowContextMenu(view, "blob-1");
  fireEvent.click(await view.findByText("Download"));

  await waitFor(() =>
    expect(view.getByText("Local bytes are unavailable.")).toBeTruthy(),
  );
});

test("changing the search query clears a stale download message", async () => {
  const view = renderBrowsePanel(
    createTestBlobStore({ readBytes: async () => null }),
  );

  await openRowContextMenu(view, "blob-1");
  fireEvent.click(await view.findByText("Download"));
  await waitFor(() =>
    expect(view.getByText("Local bytes are unavailable.")).toBeTruthy(),
  );

  fireEvent.change(
    view.getByLabelText("Search blobs, storage keys, documents, or slots"),
    { target: { value: "blob-2" } },
  );

  await waitFor(() =>
    expect(view.queryByText("Local bytes are unavailable.")).toBeNull(),
  );
});

test("a download resolving after a query change shows no stale message", async () => {
  // Hold the read open so it resolves only after the user has moved on.
  let resolveRead: ((value: BlobBytes | null) => void) | null = null;
  const blobStore = createTestBlobStore({
    readBytes: () =>
      new Promise<BlobBytes | null>((resolve) => {
        resolveRead = resolve;
      }),
  });
  const view = renderBrowsePanel(blobStore);

  await openRowContextMenu(view, "blob-1");
  fireEvent.click(await view.findByText("Download"));

  // User searches away while the read is still pending.
  fireEvent.change(
    view.getByLabelText("Search blobs, storage keys, documents, or slots"),
    { target: { value: "blob-2" } },
  );

  // The read now fails; its result belongs to a superseded download and must
  // not resurface the "unavailable" message.
  await act(async () => {
    resolveRead?.(null);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(view.queryByText("Local bytes are unavailable.")).toBeNull();
});

test("right-click opens the menu without bubbling to the pane menu", async () => {
  // The blob browser renders inside a Pane whose own onContextMenu opens the
  // desktop menu; the row right-click must stop there so both do not appear.
  let ancestorContextMenus = 0;
  const view = render(
    // Mirrors the real Pane: a role="application" section that opens the desktop
    // menu on right-click.
    <section
      aria-label="pane"
      onContextMenu={() => {
        ancestorContextMenus += 1;
      }}
      role="application"
    >
      {createBlobBrowserElement({ rows: createSequentialBlobRows(2) })}
    </section>,
  );

  await openRowContextMenu(view, "blob-1");

  expect(await view.findByText("Download")).toBeTruthy();
  expect(ancestorContextMenus).toBe(0);
});

test("blob detail previews audio and video with shared playback controls", async () => {
  const rows = [
    createTestBlobRow({
      blobId: "blob-audio",
      mimeType: "audio/mpeg",
      name: "voice.mp3",
      storageKey: "storage-audio",
    }),
    createTestBlobRow({
      blobId: "blob-video",
      mimeType: "video/mp4",
      name: "clip.mp4",
      storageKey: "storage-video",
    }),
  ];
  const blobStore = createTestBlobStore({
    readBytes: async () => new Uint8Array([1, 2, 3]) as BlobBytes,
  });
  const audioView = renderBlobBrowserPanel({
    blobStore,
    rows,
    route: { blobId: "blob-audio", storageKey: null },
  });

  const audio = (await audioView.findByLabelText(
    "voice.mp3",
  )) as HTMLAudioElement;
  expect(audio.tagName).toBe("AUDIO");
  expect(audio.controls).toBe(true);
  expect(audio.classList.contains("media-preview--audio")).toBe(true);
  audioView.unmount();

  const videoView = renderBlobBrowserPanel({
    blobStore,
    rows,
    route: { blobId: "blob-video", storageKey: null },
  });
  const video = (await videoView.findByLabelText(
    "clip.mp4",
  )) as HTMLVideoElement;

  expect(video.tagName).toBe("VIDEO");
  expect(video.controls).toBe(true);
  expect(video.classList.contains("media-preview--video")).toBe(true);
});

// The blob detail screen's own Open/Download actions now live on the window
// toolbar; they are covered in ExplorerBlobBrowserToolbar.test.tsx, which mounts
// the chrome that renders them.

test("blob detail renders the preview above the metadata", async () => {
  const view = renderBlobBrowserPanel({
    rows: createSequentialBlobRows(2),
    route: { blobId: "blob-1", storageKey: null },
  });

  const preview = await view.findByText("Preview");
  const metadata = view.getByText("Blob Metadata");
  // Node.DOCUMENT_POSITION_FOLLOWING (4) means metadata comes after preview.
  expect(
    preview.compareDocumentPosition(metadata) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(
    metadata
      .closest("section")
      ?.querySelector("table")
      ?.classList.contains("mini-app-info-table--borderless"),
  ).toBe(true);
});

test("image rows show a thumbnail while other rows show a file icon", async () => {
  const bytes = new Uint8Array([1, 2, 3]) as BlobBytes;
  const view = renderBlobBrowserPanel({
    blobStore: createTestBlobStore({ readBytes: async () => bytes }),
    rows: createSequentialBlobRows(2),
  });

  // blob-2 is image/png: its bytes load into an inline <img> thumbnail.
  await waitFor(() =>
    expect(
      view.container.querySelector("img.explorer-blob-browser-thumb-image"),
    ).not.toBeNull(),
  );
  // blob-1 is text/plain: no thumbnail, so a file-type icon stands in.
  expect(
    view.container.querySelector(".explorer-blob-browser-thumb-icon"),
  ).not.toBeNull();
});

test("large blobs skip automatic preview and thumbnail reads", async () => {
  const readKeys: string[] = [];
  const largeImage = createTestBlobRow({
    blobId: "blob-large",
    byteLength: 5 * 1024 * 1024 + 1,
    mimeType: "image/png",
    storageKey: "storage-large",
  });
  const view = renderBlobBrowserPanel({
    blobStore: createTestBlobStore({
      readBytes: async (storageKey) => {
        readKeys.push(storageKey);
        return new Uint8Array([1, 2, 3]) as BlobBytes;
      },
    }),
    rows: [largeImage],
    route: { blobId: largeImage.blobId, storageKey: null },
  });

  await view.findByText("No inline preview for this blob.");
  await act(async () => Promise.resolve());
  expect(readKeys).toEqual([]);
});

test("the blob id is hidden from the row but stays the button's label", async () => {
  const view = renderBrowsePanel(createTestBlobStore());

  // The compact id text is gone from the cell, but the row action button keeps
  // the full id as its accessible name (and cell tooltip).
  const button = await view.findByRole("button", { name: "blob-1" });
  expect(button.textContent).toBe("");
});

test("pick mode does not offer a row download context menu", async () => {
  const view = renderBlobBrowserPanel({
    onPickBlob: () => undefined,
    pickTarget: DEFAULT_BLOB_PICK_TARGET,
    rows: createSequentialBlobRows(2),
  });

  await openRowContextMenu(view, "blob-2");
  expect(view.queryByText("Download")).toBeNull();
});
