import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type CompletedDownloadItem,
  type ContainerDocumentQueries,
  createDomainScope,
  type PendingDownloadQueueItem,
  type RetryDocumentDownloadInput,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItemValue,
  WindowMenuProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { createMockEngineClient } from "../../../../../test/helpers/mockEngineClient";
import * as UseIdentityEngineClient from "../../../../providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../../../providers/sdk/TearleadsProvider";
import {
  type ExplorerDownloadDestinations,
  ExplorerDownloadsPanel,
} from "./ExplorerDownloadsPanel";

const noDestinations: ExplorerDownloadDestinations = {
  openBlobDetail: () => undefined,
  openContainerInfoRoute: () => undefined,
  openDocumentInfoRoute: () => undefined,
};

let retries: RetryDocumentDownloadInput[] = [];
let retryDownload = async (input: RetryDocumentDownloadInput) => {
  retries.push(input);
  return true;
};
let tearleadsSpy: ReturnType<typeof spyOn> | null = null;
let engineClientSpy: ReturnType<typeof spyOn> | null = null;
let mockEngine = createMockEngineClient();
let completedDownloads: CompletedDownloadItem[] = [];

beforeEach(() => {
  retries = [];
  completedDownloads = [];
  retryDownload = async (input) => {
    retries.push(input);
    return true;
  };
  mockEngine = createMockEngineClient({
    dispatch: (cmd) => {
      if (cmd.method === "syncNow") {
        return { kind: "ok" };
      }
      if (cmd.method === "listDownloadHistory") {
        return { items: [...completedDownloads], kind: "downloadHistory" };
      }
      if (cmd.method === "clearDownloadHistory") {
        const cleared = completedDownloads.length > 0;
        completedDownloads = [];
        return { cleared, kind: "downloadHistoryCleared" };
      }
      return undefined;
    },
  });
  tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
    documents: {
      retryDownload: (input: RetryDocumentDownloadInput) =>
        retryDownload(input),
    },
  } as unknown as Tearleads);
  engineClientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);
});

afterEach(() => {
  cleanup();
  tearleadsSpy?.mockRestore();
  engineClientSpy?.mockRestore();
});

function ToolbarProbe() {
  const refresh = useWindowRefreshMenuItemValue();
  return refresh ? (
    <button disabled={refresh.disabled} onClick={refresh.onClick} type="button">
      {refresh.label}
    </button>
  ) : null;
}

function WithToolbar(params: { children: ReactNode }) {
  return (
    <WindowMenuProvider>
      {params.children}
      <ToolbarProbe />
    </WindowMenuProvider>
  );
}

test("Downloads shows unknown items and failures, then drops a row that left unrecorded", async () => {
  let items: ReadonlyArray<PendingDownloadQueueItem> = [
    {
      localId: "local",
      documentId: "remote",
      objectKind: "document",
      title: null,
      reason: "initial",
      lastError: "Unable to fetch content",
    },
  ];
  // The row leaves the queue without the SDK recording a finished download,
  // as a deletion does.
  const documentQueries = {
    listPendingDownloads: async () => items,
  } as unknown as ContainerDocumentQueries;
  const domainScope = createDomainScope();
  const view = render(
    <ExplorerDownloadsPanel
      destinations={noDestinations}
      dbReady
      documentQueries={documentQueries}
      domainScope={domainScope}
      online
      isAuthenticated
    />,
  );
  await waitFor(() =>
    expect(view.getByText("Document awaiting content")).toBeTruthy(),
  );
  expect(view.getByText("Unable to fetch content")).toBeTruthy();
  expect(view.getByText("Sync error")).toBeTruthy();
  expect(view.queryByText("Syncing document...")).toBeNull();
  expect(
    view.queryByRole("button", { name: /Document awaiting content/ }),
  ).toBeNull();
  await act(async () => {
    items = [];
    mockEngine.emitSlice("sync-queues");
  });
  await waitFor(() =>
    expect(view.getByText("No pending downloads.")).toBeTruthy(),
  );
  expect(view.queryByText("Document awaiting content")).toBeNull();
});

test("Downloads distinguishes waiting offline from a failed queue read", async () => {
  let fail = false;
  const documentQueries = {
    listPendingDownloads: async () => {
      if (fail) throw new Error("Storage unavailable");
      return [
        {
          localId: "folder",
          documentId: "metadata",
          objectKind: "container",
          title: null,
          reason: "initial",
          lastError: null,
        },
      ];
    },
  } as unknown as ContainerDocumentQueries;
  const domainScope = createDomainScope();
  const renderPanel = (input: { isAuthenticated: boolean }) => (
    <WindowMenuProvider>
      <ExplorerDownloadsPanel
        destinations={noDestinations}
        dbReady
        documentQueries={documentQueries}
        domainScope={domainScope}
        online={false}
        isAuthenticated={input.isAuthenticated}
      />
      <ToolbarProbe />
    </WindowMenuProvider>
  );
  const view = render(renderPanel({ isAuthenticated: true }));
  await waitFor(() =>
    expect(view.getByText("Waiting for connection")).toBeTruthy(),
  );
  expect(view.getByText("Folder awaiting metadata")).toBeTruthy();
  // The toolbar Refresh replaces Sync now and keeps its offline restriction.
  expect(view.queryByRole("button", { name: "Sync now" })).toBeNull();
  expect(
    view.getByRole("button", { name: "Refresh" }).hasAttribute("disabled"),
  ).toBe(true);
  fail = true;
  view.rerender(renderPanel({ isAuthenticated: false }));
  // Sync activity re-reads the queue.
  await act(async () => {
    mockEngine.emitSlice("sync-queues");
  });
  await waitFor(() =>
    expect(view.getByRole("alert").textContent).toBe("Storage unavailable"),
  );
  expect(view.queryByText("No pending downloads.")).toBeNull();
  // The failed read keeps the last rows, and signing out keeps Refresh off.
  expect(view.getByText("Waiting for sign-in")).toBeTruthy();
  expect(
    view.getByRole("button", { name: "Refresh" }).hasAttribute("disabled"),
  ).toBe(true);
});

test("Downloads keeps the title of a hydrated document with pages remaining", async () => {
  const documentQueries = {
    listPendingDownloads: async () => [
      {
        localId: "local",
        documentId: "remote",
        objectKind: "document",
        title: "Holiday.jpg",
        reason: "continuation",
        lastError: null,
      },
    ],
  } as unknown as ContainerDocumentQueries;
  const view = render(
    <ExplorerDownloadsPanel
      destinations={noDestinations}
      dbReady
      documentQueries={documentQueries}
      domainScope={createDomainScope()}
      online
      isAuthenticated
    />,
  );
  await waitFor(() => expect(view.getByText("Holiday.jpg")).toBeTruthy());
  expect(view.getByText("More pages pending")).toBeTruthy();
  expect(view.getByText("1 pending download")).toBeTruthy();
});

function attachmentDownload(input: {
  documentId: string;
  fileName: string;
  localId: string;
  slotId: string;
  title: string;
}): PendingDownloadQueueItem {
  return {
    ...input,
    objectKind: "attachment",
    reason: "initial",
    lastError: null,
  };
}

test("Downloads lists first file downloads, retries each document once, and keeps stored files Complete", async () => {
  const saw = { documentId: "saw-remote", localId: "saw", title: "Saw" };
  const fridge = {
    documentId: "fridge-remote",
    localId: "fridge",
    title: "Refrigerator",
  };
  let items: ReadonlyArray<PendingDownloadQueueItem> = [
    attachmentDownload({ ...saw, fileName: "blade.jpg", slotId: "photos:1" }),
    attachmentDownload({ ...saw, fileName: "side.jpg", slotId: "photos:2" }),
    attachmentDownload({
      ...fridge,
      fileName: "receipt.pdf",
      slotId: "receipt",
    }),
  ];
  const documentQueries = {
    listPendingDownloads: async () => items,
  } as unknown as ContainerDocumentQueries;
  const domainScope = createDomainScope();
  const completeSawDownloads = () => {
    for (const item of items) {
      if (item.objectKind === "attachment" && item.localId === "saw") {
        completedDownloads.unshift({
          ...saw,
          blobId: null,
          containerId: "garage",
          fileName: item.fileName,
          objectKind: "attachment",
          slotId: item.slotId,
          storageKey: `blob-${item.slotId}`,
        });
      }
    }
    items = items.filter((item) => item.localId !== "saw");
    mockEngine.emitSlice("sync-queues");
  };
  const view = render(
    <WithToolbar>
      <ExplorerDownloadsPanel
        destinations={noDestinations}
        dbReady
        documentQueries={documentQueries}
        domainScope={domainScope}
        online
        isAuthenticated
      />
    </WithToolbar>,
  );
  await waitFor(() => expect(view.getByText("blade.jpg")).toBeTruthy());
  expect(view.getByText("side.jpg")).toBeTruthy();
  expect(view.getByText("receipt.pdf")).toBeTruthy();
  expect(view.getAllByText("Saw")).toHaveLength(2);
  expect(view.getByText("Refrigerator")).toBeTruthy();
  expect(view.getAllByText("Waiting for file")).toHaveLength(3);
  expect(view.getByText("3 pending downloads")).toBeTruthy();

  retryDownload = async (input) => {
    retries.push(input);
    if (input.localId === "saw") completeSawDownloads();
    return true;
  };
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  });
  expect(retries).toEqual([
    { documentId: "saw-remote", localId: "saw" },
    { documentId: "fridge-remote", localId: "fridge" },
  ]);
  await waitFor(() =>
    expect(view.getByText("1 pending download")).toBeTruthy(),
  );
  // The stored photos stay listed as Complete; the receipt is still waiting.
  await waitFor(() => expect(view.getAllByText("Complete")).toHaveLength(2));
  expect(view.getByText("blade.jpg")).toBeTruthy();
  expect(view.getByText("side.jpg")).toBeTruthy();
  expect(view.getByText("receipt.pdf")).toBeTruthy();
  expect(view.getByText("Waiting for file")).toBeTruthy();
});

test("a failed retry request leaves the file pending", async () => {
  const documentQueries = {
    listPendingDownloads: async () => [
      attachmentDownload({
        documentId: "drill-remote",
        fileName: "drill.png",
        localId: "drill",
        slotId: "photo",
        title: "Drill",
      }),
    ],
  } as unknown as ContainerDocumentQueries;
  retryDownload = async () => {
    throw new Error("database closed");
  };
  const view = render(
    <WithToolbar>
      <ExplorerDownloadsPanel
        destinations={noDestinations}
        dbReady
        documentQueries={documentQueries}
        domainScope={createDomainScope()}
        online
        isAuthenticated
      />
    </WithToolbar>,
  );
  await waitFor(() => expect(view.getByText("drill.png")).toBeTruthy());
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  });
  expect(view.getByText("drill.png")).toBeTruthy();
  expect(view.getByText("1 pending download")).toBeTruthy();
});

test("Refresh retries only the documents whose files are shown", async () => {
  const items = Array.from({ length: 101 }, (_, index) =>
    attachmentDownload({
      documentId: `remote-${index}`,
      fileName: `photo-${index}.jpg`,
      localId: `local-${index}`,
      slotId: "photo",
      title: `Document ${index}`,
    }),
  );
  const documentQueries = {
    listPendingDownloads: async () => items,
  } as unknown as ContainerDocumentQueries;
  const view = render(
    <WithToolbar>
      <ExplorerDownloadsPanel
        destinations={noDestinations}
        dbReady
        documentQueries={documentQueries}
        domainScope={createDomainScope()}
        online
        isAuthenticated
      />
    </WithToolbar>,
  );
  await waitFor(() => expect(view.getByText("photo-99.jpg")).toBeTruthy());
  expect(view.queryByText("photo-100.jpg")).toBeNull();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  });
  expect(retries).toHaveLength(100);
  expect(retries.at(-1)).toEqual({
    documentId: "remote-99",
    localId: "local-99",
  });
});

test("Downloads reads nothing into the shared queue while the database is closed", async () => {
  let reads = 0;
  const documentQueries = {
    listPendingDownloads: async () => {
      reads += 1;
      throw new Error("Database is locked");
    },
  } as unknown as ContainerDocumentQueries;
  const view = render(
    <ExplorerDownloadsPanel
      destinations={noDestinations}
      dbReady={false}
      documentQueries={documentQueries}
      domainScope={createDomainScope()}
      online
      isAuthenticated
    />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  // A failure here would reach the tray's popover through the store, and the
  // engine's download history must not be queried while closed either.
  expect(reads).toBe(0);
  expect(
    mockEngine.dispatched.filter((cmd) => cmd.method === "listDownloadHistory"),
  ).toHaveLength(0);
  expect(view.queryByText("Database is locked")).toBeNull();
});
