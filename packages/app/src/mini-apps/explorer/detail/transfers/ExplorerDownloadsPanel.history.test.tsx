import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  type CompletedDownloadItem,
  type ContainerDocumentQueries,
  createDomainScope,
  type DomainScope,
  type PendingDownloadQueueItem,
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
import { createMockEngineClient } from "../../../../../test/helpers/engine/mockEngineClient";
import { openEngineClientForTest } from "../../../../../test/helpers/engineIntegrationHarness";
import * as UseIdentityEngineClient from "../../../../providers/engine/useIdentityEngineClient";
import { EXPLORER_LABELS } from "../../labels";
import {
  type ExplorerDownloadDestinations,
  ExplorerDownloadsPanel,
} from "./ExplorerDownloadsPanel";

const noDestinations: ExplorerDownloadDestinations = {
  openBlobDetail: () => undefined,
  openContainerInfoRoute: () => undefined,
  openDocumentInfoRoute: () => undefined,
};

let engineClientSpy: ReturnType<typeof spyOn> | null = null;
let onSyncNow: () => Promise<void> | void = () => undefined;
let engineHistory: CompletedDownloadItem[] = [];
let clearHistoryError: Error | null = null;
let mockEngine = createMockEngineClient();

// These downloads are documents, so Refresh asks for no file retries.
beforeEach(() => {
  onSyncNow = () => undefined;
  engineHistory = [];
  clearHistoryError = null;
  mockEngine = createMockEngineClient({
    dispatch: async (cmd) => {
      if (cmd.method === "syncNow") {
        await onSyncNow();
        mockEngine.emitSlice("sync-queues");
        return { kind: "ok" };
      }
      if (cmd.method === "listDownloadHistory") {
        return { items: [...engineHistory], kind: "downloadHistory" };
      }
      if (cmd.method === "clearDownloadHistory") {
        if (clearHistoryError) throw clearHistoryError;
        const cleared = engineHistory.length > 0;
        engineHistory = [];
        if (cleared) mockEngine.emitSlice("sync-queues");
        return { cleared, kind: "downloadHistoryCleared" };
      }
      return undefined;
    },
  });
  engineClientSpy = spyOn(
    UseIdentityEngineClient,
    "useIdentityEngineClient",
  ).mockReturnValue(mockEngine.client);
});

afterEach(() => {
  cleanup();
  engineClientSpy?.mockRestore();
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

// Stands in for the Explorer's own reconciliation Refresh, which the view
// under it overrides while open.
function ExplorerRefresh(params: { onRefresh: () => void }) {
  useWindowRefreshMenuItem({ onRefresh: params.onRefresh, priority: 100 });
  return null;
}

function queueItem(localId: string, title: string): PendingDownloadQueueItem {
  return {
    documentId: `remote-${localId}`,
    lastError: null,
    localId,
    objectKind: "document",
    reason: "continuation",
    title,
  };
}

// A durable queue the engine finishes pulls from: a finished pull leaves the
// queue and lands in the engine's download history, signaling `"sync-queues"`.
function createQueue() {
  const queue = {
    items: [queueItem("alpha", "Alpha"), queueItem("beta", "Beta")],
  };
  const documentQueries = {
    listPendingDownloads: async () => queue.items,
  } as unknown as ContainerDocumentQueries;
  const finish = (localId: string, emit = true) => {
    queue.items = queue.items.filter((item) => item.localId !== localId);
    engineHistory = [
      {
        containerId: "root",
        documentId: `remote-${localId}`,
        localId,
        objectKind: "document",
        title: localId === "alpha" ? "Alpha" : "Beta",
      },
      ...engineHistory.filter((item) => item.localId !== localId),
    ];
    if (emit) mockEngine.emitSlice("sync-queues");
  };
  return { documentQueries, finish, queue };
}

function renderDownloads(input: {
  documentQueries: ContainerDocumentQueries;
  domainScope: DomainScope;
  onExplorerRefresh?: () => void;
  showDownloads?: boolean;
}) {
  return (
    <WindowMenuProvider>
      <ExplorerRefresh onRefresh={input.onExplorerRefresh ?? (() => {})} />
      {input.showDownloads === false ? null : (
        <ExplorerDownloadsPanel
          destinations={noDestinations}
          dbReady
          documentQueries={input.documentQueries}
          domainScope={input.domainScope}
          online
          isAuthenticated
        />
      )}
      <ToolbarProbe />
    </WindowMenuProvider>
  );
}

async function refreshAndSettle(
  view: ReturnType<typeof render>,
): Promise<boolean> {
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    await Promise.resolve();
  });
  return true;
}

function getRow(view: ReturnType<typeof render>, name: string): HTMLElement {
  const row = view.getByText(name).closest("tr");
  if (!(row instanceof HTMLElement)) throw new Error(`No row for ${name}`);
  return row;
}

function expectRow(
  view: ReturnType<typeof render>,
  name: string,
  expected: { percent: string; status: string },
) {
  const row = within(getRow(view, name));
  expect(row.getByText(expected.status)).toBeTruthy();
  expect(row.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
    expected.percent,
  );
}

test("a download that finishes stays Complete across a view switch and refresh", async () => {
  const domainScope = createDomainScope();
  const { documentQueries, finish, queue } = createQueue();
  onSyncNow = async () => {
    if (queue.items.some((item) => item.localId === "alpha")) {
      finish("alpha", false);
    }
    queue.items = queue.items.map((item) =>
      item.localId === "beta"
        ? { ...item, lastError: "Unable to fetch content" }
        : item,
    );
  };
  const view = render(renderDownloads({ documentQueries, domainScope }));
  await waitFor(() =>
    expect(view.getByText("2 pending downloads")).toBeTruthy(),
  );
  expectRow(view, "Alpha", { percent: "25", status: "More pages pending" });

  expect(await refreshAndSettle(view)).toBe(true);
  await waitFor(() =>
    expect(view.getByText("1 pending download")).toBeTruthy(),
  );
  await waitFor(() =>
    expectRow(view, "Alpha", { percent: "100", status: "Complete" }),
  );
  expectRow(view, "Beta", { percent: "25", status: "Sync error" });
  expect(view.getByText("Unable to fetch content")).toBeTruthy();
  expect(view.getAllByText("Complete")).toHaveLength(1);

  // Switch to another Explorer view, then back, and refresh again.
  view.rerender(
    renderDownloads({ documentQueries, domainScope, showDownloads: false }),
  );
  expect(view.queryByText("Alpha")).toBeNull();
  view.rerender(renderDownloads({ documentQueries, domainScope }));
  expectRow(view, "Alpha", { percent: "100", status: "Complete" });
  expect(await refreshAndSettle(view)).toBe(true);
  await waitFor(() =>
    expect(view.getByText("1 pending download")).toBeTruthy(),
  );
  expect(view.getAllByText("Alpha")).toHaveLength(1);
  expectRow(view, "Alpha", { percent: "100", status: "Complete" });
  expectRow(view, "Beta", { percent: "25", status: "Sync error" });
});

test("a download that finishes while Downloads is closed is Complete on return", async () => {
  const domainScope = createDomainScope();
  const { documentQueries, finish } = createQueue();
  const view = render(renderDownloads({ documentQueries, domainScope }));
  await waitFor(() =>
    expect(view.getByText("2 pending downloads")).toBeTruthy(),
  );
  view.rerender(
    renderDownloads({ documentQueries, domainScope, showDownloads: false }),
  );
  finish("beta");
  view.rerender(renderDownloads({ documentQueries, domainScope }));
  await waitFor(() =>
    expectRow(view, "Beta", { percent: "100", status: "Complete" }),
  );
  expect(view.getByText("1 pending download")).toBeTruthy();
});

// Downloads that started and finished before any Downloads view opened in
// this scope, as after a reload: the engine recorded them anyway.
test("downloads that finish before Downloads first opens are listed Complete", async () => {
  const domainScope = createDomainScope();
  const { documentQueries, finish } = createQueue();
  finish("alpha", false);
  finish("beta", false);
  const view = render(renderDownloads({ documentQueries, domainScope }));
  await waitFor(() =>
    expect(view.getByText("0 pending downloads")).toBeTruthy(),
  );
  await waitFor(() =>
    expectRow(view, "Alpha", { percent: "100", status: "Complete" }),
  );
  expectRow(view, "Beta", { percent: "100", status: "Complete" });
  // Closing and reopening the panel keeps the history, which the engine owns.
  view.rerender(
    renderDownloads({ documentQueries, domainScope, showDownloads: false }),
  );
  expect(view.queryByText("Alpha")).toBeNull();
  view.rerender(renderDownloads({ documentQueries, domainScope }));
  expect(view.getAllByText("Complete")).toHaveLength(2);
});

test("Downloads owns the toolbar Refresh only while it is open", async () => {
  const domainScope = createDomainScope();
  const { documentQueries } = createQueue();
  let laneRuns = 0;
  onSyncNow = async () => {
    laneRuns += 1;
  };
  let explorerRefreshes = 0;
  const onExplorerRefresh = () => {
    explorerRefreshes += 1;
  };
  const view = render(
    renderDownloads({ documentQueries, domainScope, onExplorerRefresh }),
  );
  await view.findByRole("button", { name: "Refresh" });
  expect(await refreshAndSettle(view)).toBe(true);
  expect(laneRuns).toBe(1);
  expect(explorerRefreshes).toBe(0);

  view.rerender(
    renderDownloads({
      documentQueries,
      domainScope,
      onExplorerRefresh,
      showDownloads: false,
    }),
  );
  fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  expect(explorerRefreshes).toBe(1);
  expect(laneRuns).toBe(1);
});

test("Clear completed downloads removes finished rows via engine clearDownloadHistory without touching pending ones", async () => {
  const domainScope = createDomainScope();
  const { documentQueries, finish } = createQueue();
  const view = render(renderDownloads({ documentQueries, domainScope }));
  await waitFor(() =>
    expect(view.getByText("2 pending downloads")).toBeTruthy(),
  );

  const clearButton = (await view.findByRole("button", {
    name: EXPLORER_LABELS.downloadsClearCompletedAction,
  })) as HTMLButtonElement;
  expect(clearButton.disabled).toBe(true);

  await act(async () => {
    finish("alpha");
  });
  await waitFor(() =>
    expectRow(view, "Alpha", { percent: "100", status: "Complete" }),
  );
  expect(clearButton.disabled).toBe(false);

  // A failed engine clear leaves completed rows intact instead of lying.
  clearHistoryError = new Error("engine busy");
  await act(async () => {
    fireEvent.click(clearButton);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(
    mockEngine.dispatched.filter(
      (cmd) => cmd.method === "clearDownloadHistory",
    ),
  ).toHaveLength(1);
  expectRow(view, "Alpha", { percent: "100", status: "Complete" });
  expect(clearButton.disabled).toBe(false);

  clearHistoryError = null;
  fireEvent.click(clearButton);

  await waitFor(() =>
    expect(
      mockEngine.dispatched.filter(
        (cmd) => cmd.method === "clearDownloadHistory",
      ),
    ).toHaveLength(2),
  );
  await waitFor(() => expect(view.queryByText("Alpha")).toBeNull());
  expect(view.queryByRole("dialog")).toBeNull();
  expect(clearButton.disabled).toBe(true);
  expectRow(view, "Beta", { percent: "25", status: "More pages pending" });

  // A subsequent completion appears normally and re-enables the button.
  await act(async () => {
    finish("beta");
  });
  await waitFor(() =>
    expectRow(view, "Beta", { percent: "100", status: "Complete" }),
  );
  expect(clearButton.disabled).toBe(false);
});

test("Refresh dispatches syncRequestAttachmentSync against the real Rust engine", async () => {
  const client = await openEngineClientForTest({
    runtimePeerSeed: "downloads-retry-peer",
  });
  await client.dispatch({
    config: {
      apiOrigin: "https://api.example.test",
      appKind: "web",
      deviceId: "device-1",
      userId: "user-1",
    },
    initialCrawl: false,
    method: "syncStart",
    online: false,
    session: {
      issuedAtMs: Date.now(),
      token: "token-1",
      userId: "user-1",
    },
  });
  const resolved: Array<{
    readonly documentId: string;
    readonly kind: string;
    readonly localId: string;
  }> = [];
  const originalDispatch = client.dispatch.bind(client);
  const dispatchSpy = spyOn(client, "dispatch").mockImplementation(
    async (command) => {
      const result = await originalDispatch(command);
      if (command.method === "syncRequestAttachmentSync") {
        resolved.push({
          documentId: command.documentId,
          kind: result.kind,
          localId: command.localId,
        });
      }
      return result;
    },
  );
  engineClientSpy?.mockReturnValue(client);
  try {
    const documentQueries = {
      listPendingDownloads: async () => [
        {
          documentId: "saw-remote",
          fileName: "blade.jpg",
          lastError: null,
          localId: "saw",
          objectKind: "attachment" as const,
          reason: "initial" as const,
          slotId: "photos:1",
          title: "Saw",
        },
      ],
    } as unknown as ContainerDocumentQueries;
    const view = render(
      <WindowMenuProvider>
        <ExplorerDownloadsPanel
          destinations={noDestinations}
          dbReady
          documentQueries={documentQueries}
          domainScope={createDomainScope()}
          online
          isAuthenticated
        />
        <ToolbarProbe />
      </WindowMenuProvider>,
    );
    await waitFor(() => expect(view.getByText("blade.jpg")).toBeTruthy());
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    });
    await waitFor(() =>
      expect(resolved).toEqual([
        { documentId: "saw-remote", kind: "syncStatus", localId: "saw" },
      ]),
    );
  } finally {
    dispatchSpy.mockRestore();
    await client.close();
  }
});
