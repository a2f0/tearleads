import { afterEach, expect, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
  type DomainScope,
  getOrCreateDomainSyncCoordinator,
  waitForDomainSyncCoordinatorToSettle,
} from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItem,
  useWindowRefreshMenuItemValue,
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
import { item as createWriteQueueItem } from "../../../../../test/helpers/explorer/syncPanelFixtures";
import { getOrCreateExplorerUploadHistory } from "../../../../stores/explorer/explorerUploadHistory";
import type { ImportExplorerDroppedFiles } from "../../../../stores/explorer/useExplorerDroppedFileImport";
import { useExplorerUploadManager } from "../../hooks/useExplorerUploadManager";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerOutgoingPanel } from "./ExplorerOutgoingPanel";

const scopes: DomainScope[] = [];

afterEach(() => {
  cleanup();
  for (const scope of scopes.splice(0)) {
    getOrCreateDomainSyncCoordinator(scope).dispose();
  }
});

function ToolbarProbe() {
  const refresh = useWindowRefreshMenuItemValue();
  const actions = useWindowTitleBarActions();
  return (
    <>
      {refresh ? (
        <button
          disabled={refresh.disabled}
          onClick={refresh.onClick}
          type="button"
        >
          {refresh.label}
        </button>
      ) : null}
      {actions.map((action) => (
        <button
          disabled={action.disabled}
          key={action.id}
          onClick={action.onClick}
          type="button"
        >
          {action.label}
        </button>
      ))}
    </>
  );
}

function ExplorerRefresh(params: { onRefresh: () => void }) {
  useWindowRefreshMenuItem({ onRefresh: params.onRefresh, priority: 100 });
  return null;
}

interface HarnessProps {
  dbReady?: boolean;
  documentQueries: Pick<ContainerDocumentQueries, "loadDocumentSyncState"> &
    Partial<Pick<ContainerDocumentQueries, "listPendingWrites">>;
  domainScope: DomainScope;
  importDroppedFiles: ImportExplorerDroppedFiles;
  onExplorerRefresh?: () => void;
  online?: boolean;
  selectedEntryKey?: string;
  showOutgoing?: boolean;
  startRef: { current: (files: ReadonlyArray<File>) => void };
}

// The manager lives above the tabs, as in Explorer, so switching tabs keeps it.
// The Outgoing tab lists the files; its write queue reads nothing while the
// database is closed.
function Harness(props: HarnessProps) {
  const manager = useExplorerUploadManager({
    documentQueries: props.documentQueries,
    domainScope: props.domainScope,
    importDroppedFiles: props.importDroppedFiles,
  });
  props.startRef.current = (files) => manager.startImport("folder", files);
  return (
    <WindowMenuProvider>
      <ExplorerRefresh onRefresh={props.onExplorerRefresh ?? (() => {})} />
      {props.showOutgoing === false ? null : (
        <ExplorerOutgoingPanel
          billingBlockedOrganizationId={null}
          dbReady={props.dbReady ?? false}
          documentQueries={props.documentQueries as ContainerDocumentQueries}
          domainScope={props.domainScope}
          isAuthenticated
          nodes={[]}
          online={props.online ?? true}
          openContainerInfoRoute={() => undefined}
          openDocument={() => undefined}
          openWriteQueueEntryRoute={() => undefined}
          organizationNamesById={new Map()}
          selectedEntryKey={props.selectedEntryKey ?? null}
          uploadManager={manager}
        />
      )}
      <ToolbarProbe />
    </WindowMenuProvider>
  );
}

function createUploadWorld() {
  const domainScope = createDomainScope();
  scopes.push(domainScope);
  const synced = new Set<string>();
  const documentQueries: Pick<
    ContainerDocumentQueries,
    "loadDocumentSyncState"
  > = {
    loadDocumentSyncState: async (localId) => ({
      category: null,
      lastError: null,
      pendingAttachmentBytes: synced.has(localId) ? 0 : 1024,
      pendingAttachmentCount: synced.has(localId) ? 0 : 1,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: synced.has(localId) ? "synced" : "pending",
    }),
  };
  const imports: string[] = [];
  // Sync is not kicked on import here, so the toolbar Refresh starts it.
  const importDroppedFiles: ImportExplorerDroppedFiles = async (
    _containerId,
    files,
    options,
  ) => {
    files.forEach((file, index) => {
      imports.push(file.name);
      const localId = file.name.replace(".txt", "");
      options?.onFileImported?.({
        fileIndex: index,
        localId,
        requestSync: () => undefined,
        storageKeys: [`blob-${localId}`],
      });
    });
    return {
      aborted: false,
      completedCount: files.length,
      failedCount: 0,
      importedCount: files.length,
      importedDocuments: [],
      totalCount: files.length,
    };
  };
  const coordinator = getOrCreateDomainSyncCoordinator(domainScope);
  coordinator.registerLane("documents:alpha", {
    run: async () => {
      synced.add("alpha");
    },
  });
  coordinator.registerLane("documents:beta", { run: async () => undefined });
  // Beta's attachment is half sent.
  coordinator
    .beginUploadLane("blob-upload:beta", { blobStorageKey: "blob-beta" })
    .reportProgress({
      bytesTotal: 1024,
      bytesUploaded: 512,
      partsCompleted: 1,
      partsTotal: 2,
    });
  return { documentQueries, domainScope, importDroppedFiles, imports };
}

async function refreshAndSettle(
  view: ReturnType<typeof render>,
  domainScope: DomainScope,
) {
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    await waitForDomainSyncCoordinatorToSettle(domainScope, {
      quietMs: 0,
      timeoutMs: 1_000,
    });
  });
}

function expectRow(
  view: ReturnType<typeof render>,
  name: string,
  expected: { percent: string; status: string },
) {
  const row = view.getByText(name).closest("tr");
  if (!(row instanceof HTMLElement)) throw new Error(`No row for ${name}`);
  expect(within(row).getByText(expected.status)).toBeTruthy();
  expect(
    within(row).getByRole("progressbar").getAttribute("aria-valuenow"),
  ).toBe(expected.percent);
}

test("the first file to finish stays Complete across a tab switch and refresh", async () => {
  const world = createUploadWorld();
  const startRef = { current: (_files: ReadonlyArray<File>) => {} };
  const props = { ...world, startRef };
  const view = render(<Harness {...props} />);
  act(() =>
    startRef.current([
      new File(["Alpha"], "alpha.txt", { type: "text/plain" }),
      new File(["Beta"], "beta.txt", { type: "text/plain" }),
    ]),
  );
  await waitFor(() =>
    expect(view.getByText(/· 2 files · 2 in progress$/)).toBeTruthy(),
  );
  // Transferred bytes drive Beta's bar before sync is even requested.
  expectRow(view, "beta.txt", { percent: "50", status: "Pending sync" });
  expect(view.getByText("1/2 parts · 512 B / 1.0 KB")).toBeTruthy();

  await refreshAndSettle(view, world.domainScope);
  await waitFor(() =>
    expectRow(view, "alpha.txt", { percent: "100", status: "Complete" }),
  );
  expectRow(view, "beta.txt", { percent: "50", status: "Pending sync" });
  expect(view.getByText(/· 2 files · 1 in progress$/)).toBeTruthy();

  // Switch to Incoming and back, then refresh again.
  view.rerender(<Harness {...props} showOutgoing={false} />);
  expect(view.queryByText("alpha.txt")).toBeNull();
  view.rerender(<Harness {...props} />);
  await refreshAndSettle(view, world.domainScope);
  expect(view.getAllByText("alpha.txt")).toHaveLength(1);
  expectRow(view, "alpha.txt", { percent: "100", status: "Complete" });
  expect(view.getAllByText("Complete")).toHaveLength(1);
  expect(view.getByText(/· 2 files · 1 in progress$/)).toBeTruthy();
  // Refresh re-drove the existing uploads; nothing was imported again.
  expect(world.imports).toEqual(["alpha.txt", "beta.txt"]);
});

test("Outgoing owns the toolbar Refresh while open and keeps it off offline", async () => {
  const world = createUploadWorld();
  const startRef = { current: (_files: ReadonlyArray<File>) => {} };
  let explorerRefreshes = 0;
  const props = {
    ...world,
    onExplorerRefresh: () => {
      explorerRefreshes += 1;
    },
    startRef,
  };
  const view = render(<Harness {...props} online={false} />);
  expect(
    view.getByRole("button", { name: "Refresh" }).hasAttribute("disabled"),
  ).toBe(true);
  view.rerender(<Harness {...props} />);
  await refreshAndSettle(view, world.domainScope);
  expect(explorerRefreshes).toBe(0);
  view.rerender(<Harness {...props} showOutgoing={false} />);
  fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  expect(explorerRefreshes).toBe(1);
});

// The tab registers Refresh, not its table, so an entry's detail, which
// replaces the table, still re-requests the scope's lanes.
test("Refresh stays the Outgoing one on a write-queue entry's detail", async () => {
  const world = createUploadWorld();
  const startRef = { current: (_files: ReadonlyArray<File>) => {} };
  let explorerRefreshes = 0;
  const props = {
    ...world,
    onExplorerRefresh: () => {
      explorerRefreshes += 1;
    },
    selectedEntryKey: "document::local-1",
    startRef,
  };
  const view = render(<Harness {...props} />);
  expect(view.queryByRole("table")).toBeNull();
  await refreshAndSettle(view, world.domainScope);
  expect(explorerRefreshes).toBe(0);
  expect(
    getOrCreateDomainSyncCoordinator(world.domainScope)
      .getSnapshot()
      .lanes.find((lane) => lane.key === "documents:alpha")?.status,
  ).toBe("complete");
  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.outgoingClearCompletedAction,
    }),
  ).toBeNull();
});

test("Clear completed uploads drops only Complete rows and preserves non-complete ones", async () => {
  const world = createUploadWorld();
  const startRef = { current: (_files: ReadonlyArray<File>) => {} };
  const props = { ...world, startRef };
  const view = render(<Harness {...props} />);

  const clearButton = (await view.findByRole("button", {
    name: EXPLORER_LABELS.outgoingClearCompletedAction,
  })) as HTMLButtonElement;
  expect(clearButton.disabled).toBe(true);

  act(() => {
    startRef.current([
      new File(["Alpha"], "alpha.txt", { type: "text/plain" }),
      new File(["Beta"], "beta.txt", { type: "text/plain" }),
    ]);
    // Add non-complete terminal upload rows to verify only Complete is cleared.
    getOrCreateExplorerUploadHistory(world.domainScope).add([
      {
        containerId: "folder",
        error: "Permission denied",
        fileName: "failed.txt",
        fileSize: 12,
        id: "upload-failed",
        localId: null,
        status: "failed",
        storageKeys: [],
      },
      {
        containerId: "folder",
        error: null,
        fileName: "cancelled.txt",
        fileSize: 12,
        id: "upload-cancelled",
        localId: null,
        status: "cancelled",
        storageKeys: [],
      },
    ]);
  });

  await waitFor(() => expect(view.getByText("alpha.txt")).toBeTruthy());
  expect(clearButton.disabled).toBe(true);

  await refreshAndSettle(view, world.domainScope);
  await waitFor(() =>
    expectRow(view, "alpha.txt", { percent: "100", status: "Complete" }),
  );
  expect(clearButton.disabled).toBe(false);

  fireEvent.click(clearButton);

  await waitFor(() => expect(view.queryByText("alpha.txt")).toBeNull());
  expect(view.queryByRole("dialog")).toBeNull();
  expect(clearButton.disabled).toBe(true);
  expectRow(view, "beta.txt", { percent: "50", status: "Pending sync" });
  expect(view.getByText("failed.txt")).toBeTruthy();
  expect(view.getByText("cancelled.txt")).toBeTruthy();
});

test("Clear completed uploads stays disabled when the only uploaded file has a pending write", async () => {
  const world = createUploadWorld();
  const pendingWrite = createWriteQueueItem({
    containerId: "folder",
    localId: "alpha",
    name: "Alpha",
    organizationId: null,
    remoteId: "remote-alpha",
  });
  const startRef = { current: (_files: ReadonlyArray<File>) => {} };
  const view = render(
    <Harness
      {...world}
      dbReady
      documentQueries={{
        ...world.documentQueries,
        listPendingWrites: async () => [pendingWrite],
      }}
      startRef={startRef}
    />,
  );

  act(() => {
    getOrCreateExplorerUploadHistory(world.domainScope).add([
      {
        containerId: "folder",
        error: null,
        fileName: "alpha.txt",
        fileSize: 12,
        id: "upload-alpha",
        localId: "alpha",
        status: "uploaded",
        storageKeys: [],
      },
    ]);
  });

  await waitFor(() => expect(view.getByText("alpha.txt")).toBeTruthy());
  expectRow(view, "alpha.txt", { percent: "25", status: "Queued" });
  const clearButton = view.getByRole("button", {
    name: EXPLORER_LABELS.outgoingClearCompletedAction,
  }) as HTMLButtonElement;
  expect(clearButton.disabled).toBe(true);

  // Adding a standalone Complete upload enables Clear; clicking it removes only
  // the standalone Complete row while keeping the joined queued file intact.
  act(() => {
    getOrCreateExplorerUploadHistory(world.domainScope).add([
      {
        containerId: "folder",
        error: null,
        fileName: "standalone.txt",
        fileSize: 24,
        id: "upload-standalone",
        localId: "standalone",
        status: "uploaded",
        storageKeys: [],
      },
    ]);
  });

  await waitFor(() =>
    expectRow(view, "standalone.txt", { percent: "100", status: "Complete" }),
  );
  expect(clearButton.disabled).toBe(false);

  fireEvent.click(clearButton);

  await waitFor(() => expect(view.queryByText("standalone.txt")).toBeNull());
  expectRow(view, "alpha.txt", { percent: "25", status: "Queued" });
  expect(clearButton.disabled).toBe(true);
});
