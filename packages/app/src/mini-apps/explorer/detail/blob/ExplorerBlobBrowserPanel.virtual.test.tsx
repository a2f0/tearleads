import { afterEach, expect, test } from "bun:test";
import type { BlobInfo, BlobInfoInput } from "@tearleads/client-sdk";
import { syncedContainerDocumentObjectSyncState } from "@tearleads/client-sdk";
import {
  act,
  cleanup,
  fireEvent,
  type RenderResult,
  waitFor,
} from "@testing-library/react";
import { createTestBlobReference } from "../../../../../test/helpers/explorer/blobBrowserFixtures";
import {
  createSequentialBlobRows,
  renderBlobBrowserPanel,
} from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";

afterEach(() => {
  cleanup();
  // A test that enables a column writes the preference; leave the next one the
  // defaults it expects.
  globalThis.localStorage.clear();
});

function sliceBlobWindow(
  rows: ReadonlyArray<BlobInfo>,
  input: BlobInfoInput = {},
) {
  const limit = input.limit ?? 24;
  const offset = input.offset ?? 0;
  return {
    rows: rows.slice(offset, offset + limit),
    totalCount: rows.length,
  };
}

/** Scroll the blob table far enough to request the window at offset 12. */
function scrollBlobTable(view: RenderResult) {
  const frame = view.container.querySelector<HTMLDivElement>(
    ".explorer-blob-browser-table-wrap",
  );
  if (!frame) {
    throw new Error("Blob browser table frame was not rendered.");
  }
  frame.scrollTop = 720;
  fireEvent.scroll(frame);
}

test("blob browser opens list rows in the detail screen", async () => {
  const rows = createSequentialBlobRows(3);
  const view = renderBlobBrowserPanel({
    loadBlobInfo: async (input) => sliceBlobWindow(rows, input),
  });

  // List screen: the table is visible, the detail metadata heading is not.
  await waitFor(() => {
    expect(
      view.container.querySelector(".explorer-blob-browser-table-wrap"),
    ).toBeTruthy();
  });
  expect(view.queryByText("Blob Metadata")).toBeNull();

  // Clicking the row button opens detail.
  const blobButton = view.getByRole("button", { name: "blob-1" });
  expect(
    blobButton.classList.contains("explorer-blob-browser-row-button"),
  ).toBe(true);
  expect(
    blobButton
      .closest("tr")
      ?.classList.contains("explorer-blob-browser-table-row"),
  ).toBe(true);
  fireEvent.click(blobButton);

  await waitFor(() => {
    expect(view.getByText("Blob Metadata")).toBeTruthy();
  });
  expect(
    view.container.querySelector(".explorer-blob-browser-table-wrap"),
  ).toBeNull();
});

test("blob browser document links open documents and expose get info from the row context menu", async () => {
  const rows = createSequentialBlobRows(1);
  const firstRow = rows[0];
  if (!firstRow) {
    throw new Error("Expected a blob row.");
  }
  rows[0] = {
    ...firstRow,
    references: [createTestBlobReference()],
  };
  const selectedDocuments: Array<[string, string]> = [];
  const openedInfoRoutes: Array<[string, string]> = [];
  const view = renderBlobBrowserPanel({
    nodes: [
      {
        id: "container-1",
        kind: "container",
        name: "Projects",
        organizationId: "org-1",
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
      },
    ],
    openDocumentInfoRoute: (localId, containerId) => {
      openedInfoRoutes.push([localId, containerId]);
    },
    route: { blobId: "blob-1", storageKey: null },
    rows,
    selectDocumentProjection: (localId, containerId) => {
      selectedDocuments.push([localId, containerId]);
    },
  });

  const documentLink = await view.findByRole("button", {
    name: "Linked Note",
  });
  expect(
    documentLink.classList.contains("explorer-blob-reference-row-button"),
  ).toBe(true);
  const row = documentLink.closest("tr");
  expect(row?.classList.contains("mini-app-table-row--interactive")).toBe(true);

  fireEvent.click(documentLink);
  expect(selectedDocuments).toEqual([["local-document-1", "container-1"]]);

  fireEvent.contextMenu(row ?? documentLink, { clientX: 24, clientY: 32 });
  await waitFor(() => {
    expect(
      document.body.querySelector<HTMLButtonElement>(".menu button")
        ?.textContent,
    ).toBe("Get Info");
  });
  const getInfo =
    document.body.querySelector<HTMLButtonElement>(".menu button");
  if (!getInfo) {
    throw new Error("Expected the document-link context menu to open.");
  }
  expect(getInfo?.textContent).toBe("Get Info");
  fireEvent.click(getInfo);

  expect(openedInfoRoutes).toEqual([["local-document-1", "container-1"]]);
});

test("blob browser requests a new blob window when the table scrolls", async () => {
  const rows = createSequentialBlobRows(80);
  const calls: BlobInfoInput[] = [];
  const view = renderBlobBrowserPanel({
    loadBlobInfo: async (input = {}) => {
      calls.push(input);
      return sliceBlobWindow(rows, input);
    },
  });

  await waitFor(() => {
    expect(calls).toEqual([
      {
        limit: 24,
        offset: 0,
        query: "",
        sort: { direction: "desc", key: "updated" },
      },
    ]);
  });

  scrollBlobTable(view);

  await waitFor(() => {
    expect(calls.at(-1)).toEqual({
      limit: 24,
      offset: 12,
      query: "",
      sort: { direction: "desc", key: "updated" },
    });
  });
});

test("blob browser keeps current rows visible while the next scroll window loads", async () => {
  const rows = createSequentialBlobRows(80);
  const calls: BlobInfoInput[] = [];
  let resolveScrolledWindow:
    | ((value: { rows: BlobInfo[]; totalCount: number }) => void)
    | undefined;
  const view = renderBlobBrowserPanel({
    loadBlobInfo: async (input = {}) => {
      calls.push(input);
      if (calls.length === 1) {
        return sliceBlobWindow(rows, input);
      }

      return new Promise((resolve) => {
        resolveScrolledWindow = resolve;
      });
    },
  });

  expect(await view.findByRole("button", { name: "blob-1" })).toBeTruthy();

  scrollBlobTable(view);

  await waitFor(() => {
    expect(calls.at(-1)?.offset).toBe(12);
  });
  expect(view.getByRole("button", { name: "blob-1" })).toBeTruthy();

  await act(async () => {
    resolveScrolledWindow?.({
      rows: rows.slice(12, 36),
      totalCount: rows.length,
    });
  });

  expect(await view.findByRole("button", { name: "blob-13" })).toBeTruthy();
});

test("blob browser resets the blob window when sorting changes", async () => {
  const rows = createSequentialBlobRows(80);
  const calls: BlobInfoInput[] = [];
  let resolveSortedWindow:
    | ((value: { rows: BlobInfo[]; totalCount: number }) => void)
    | undefined;
  const view = renderBlobBrowserPanel({
    loadBlobInfo: async (input = {}) => {
      calls.push(input);
      if (input.sort?.key === "mimeType") {
        return new Promise((resolve) => {
          resolveSortedWindow = resolve;
        });
      }

      return sliceBlobWindow(rows, input);
    },
  });

  await waitFor(() => {
    expect(calls.length).toBe(1);
  });

  scrollBlobTable(view);
  await waitFor(() => {
    expect(calls.at(-1)?.offset).toBe(12);
  });

  fireEvent.click(view.getByRole("button", { name: "MIME" }));

  await waitFor(() => {
    expect(calls.filter((call) => call.sort?.key === "mimeType")).toEqual([
      {
        limit: 24,
        offset: 0,
        query: "",
        sort: { direction: "asc", key: "mimeType" },
      },
    ]);
  });
  expect(view.queryByText("No blobs.")).toBeNull();

  await act(async () => {
    resolveSortedWindow?.({
      rows: rows.slice(0, 24),
      totalCount: rows.length,
    });
  });
});

test("blob browser renders row sync badges in the rightmost column", async () => {
  const rows = createSequentialBlobRows(1);
  const firstRow = rows[0] as BlobInfo;
  rows[0] = {
    ...firstRow,
    blobId: null,
    key: "storage:storage-1",
    references: [
      createTestBlobReference({ attachmentKind: "pending", blobId: null }),
    ],
  };

  const view = renderBlobBrowserPanel({ rows });

  // Sync is hidden by default (a folded row spends the width on its two lines),
  // so wait on the row itself and then enable the column.
  expect(await view.findByRole("button", { name: "storage-1" })).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Columns" }));
  fireEvent.click(view.getByRole("checkbox", { name: "Sync Off" }));

  expect(view.getByRole("img", { name: /1 blob/u })).toBeTruthy();
  expect(view.queryByText("Sync Status")).toBeNull();
  const headerCells = Array.from(view.container.querySelectorAll("thead th"));
  const lastHeader = headerCells.at(-1);
  expect(lastHeader?.textContent).toContain("Sync");
  expect(lastHeader?.querySelector("button")?.title).toBe("Columns");
});
