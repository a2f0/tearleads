import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  type ContainerNode,
  type DocumentSearchInput,
  type DocumentSearchResult,
  type DocumentSearchResultRow,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  useWindowStatusBarRegistration,
  WindowStateProvider,
  WindowStatusBarProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import {
  createFakeDocumentIndexes,
  type FakeDocumentIndexes,
} from "../../../test/helpers/fakeDocumentIndexes";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import * as DatabaseProvider from "../../providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { MiniAppBusProvider } from "../shared/bus/bus";
import { SEARCH_LABELS } from "./labels";
import { Search } from "./Search";

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

const ROOT_NODE: ContainerNode = {
  createdAt: "2026-01-01T00:00:00.000Z",
  effectiveAccessLevel: "admin",
  icon: null,
  id: "folder-root",
  kind: "container",
  metadataDocumentId: null,
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  systemSlot: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const PASSPORT_ROW: DocumentSearchResultRow = {
  containerId: "folder-root",
  documentId: "remote-passport",
  documentKind: "note",
  itemKind: "document",
  linkedContainerCount: 1,
  localId: "doc-passport",
  matchSource: "word",
  snippet: {
    field: "body",
    segments: [
      { highlighted: false, text: "Renew " },
      { highlighted: true, text: "passport" },
      { highlighted: false, text: " before June." },
    ],
  },
  syncState: syncedContainerDocumentObjectSyncState,
  title: "Travel Checklist",
  titleSegments: [{ highlighted: false, text: "Travel Checklist" }],
  updatedAt: "2026-02-01T12:00:00.000Z",
};

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

function setupSearchMocks(options: {
  readonly documentIndexes: FakeDocumentIndexes;
  readonly searchDocuments: (
    input: DocumentSearchInput,
  ) => Promise<DocumentSearchResult>;
}) {
  const storeSnapshot = { nodes: [ROOT_NODE], ready: true };
  const containerStore = {
    getSnapshot: () => storeSnapshot,
    subscribe: () => () => undefined,
  };
  const domainScope = {};

  activeSpies.push(
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      status: "ready",
      waitingForAnotherTab: false,
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as unknown as ReturnType<
      typeof SystemBootstrapProvider.useSystemBootstrap
    >),
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: { organizationId: "org-1" },
      infra: { dbStatus: "ready" },
      state: { domainScope, online: true },
      util: { logError: () => undefined },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: {
        documentQueries: () => ({}),
        searchDocuments: options.searchDocuments,
      },
      deviceFirst: {
        open: () => ({
          containerStore,
          documentIndexes: options.documentIndexes,
        }),
      },
      documents: { getDocumentAttachmentBytes: async () => null },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );
}

// Stands in for the window or routed shell's status bar, which draws what
// Search claims it with.
function StatusBarOutlet() {
  const registration = useWindowStatusBarRegistration();
  return registration ? (
    <div className="status-bar-outlet">{registration.content}</div>
  ) : null;
}

function getStatusBar(container: HTMLElement): HTMLElement {
  const statusBar = container.querySelector<HTMLElement>(".status-bar-outlet");
  if (!statusBar) {
    throw new Error("Expected Search to claim the status bar.");
  }
  return statusBar;
}

function renderSearch() {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
  window.history.replaceState(null, "", "/app/search");
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <WindowStatusBarProvider>
            <Search />
            <StatusBarOutlet />
          </WindowStatusBarProvider>
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
}

function indexing(indexedCount: number) {
  return { indexedCount, status: "indexing", totalCount: 100 } as const;
}

describe("Search indexing status placement and live querying", () => {
  test("shows indexing and sync indicators in the status bar and streams matches while indexing", async () => {
    const documentIndexes = createFakeDocumentIndexes({
      search: { status: "idle" },
    });
    let indexedBatchReady = false;
    let unhydratedCount = 2;

    setupSearchMocks({
      documentIndexes,
      searchDocuments: async (input) => {
        if (input.query.trim().length === 0) {
          return {
            rows: [],
            totalCount: 0,
            unhydratedDocumentCount: unhydratedCount,
          };
        }
        return indexedBatchReady
          ? {
              rows: [PASSPORT_ROW],
              totalCount: 1,
              unhydratedDocumentCount: unhydratedCount,
            }
          : {
              rows: [],
              totalCount: 0,
              unhydratedDocumentCount: unhydratedCount,
            };
      },
    });

    const view = renderSearch();
    await waitFor(() => {
      expect(documentIndexes.retainCount()).toBeGreaterThan(0);
    });
    // The bar is claimed before any indexing status exists, so the status
    // arriving later never adds a row below the results pane.
    const statusBar = getStatusBar(view.container);
    const panel = view.container.querySelector(".search-panel");
    const statePanel = view.container.querySelector(".mini-app-state-panel");
    expect(panel).not.toBeNull();
    expect(statePanel).not.toBeNull();
    expect(panel?.lastElementChild).toBe(statePanel);

    act(() => {
      documentIndexes.publish("search", indexing(0));
    });

    expect(getStatusBar(view.container)).toBe(statusBar);
    expect(panel?.contains(statusBar)).toBe(false);
    // Indexing status stays out of the panel, so the empty state keeps its place.
    expect(panel?.lastElementChild).toBe(statePanel);
    expect(
      statusBar.querySelector(".search-statusbar-indexing"),
    ).not.toBeNull();
    expect(
      statusBar
        .querySelector('[role="progressbar"]')
        ?.getAttribute("aria-label"),
    ).toBe(SEARCH_LABELS.backfillProgressLabel);
    expect(statusBar.textContent).toContain("Indexing 0 of 100…");
    await waitFor(() => {
      expect(statusBar.textContent).toContain(
        "2 synced documents are not downloaded locally yet",
      );
    });

    // Searching works immediately while indexing is running.
    const input = view.getByRole("searchbox");
    expect((input as HTMLInputElement).disabled).toBe(false);
    fireEvent.change(input, { target: { value: "passport" } });
    await waitFor(() => {
      expect(view.getByText(SEARCH_LABELS.emptyNoMatchesTitle)).toBeTruthy();
      expect(
        view.getByText(SEARCH_LABELS.emptyNoMatchesWhileIndexingDescription),
      ).toBeTruthy();
    });

    // As the next batch lands mid-indexing, results appear while the status stays in the bar.
    indexedBatchReady = true;
    act(() => {
      documentIndexes.publish("search", indexing(16));
    });
    await waitFor(() => {
      expect(
        view.container.querySelector('[data-document-local-id="doc-passport"]'),
      ).not.toBeNull();
    });
    const tableFrameWhileIndexing = view.container.querySelector(
      ".search-item-table-wrap",
    );
    expect(tableFrameWhileIndexing).not.toBeNull();
    expect(panel?.lastElementChild).toBe(tableFrameWhileIndexing);
    expect(statusBar.textContent).toContain("Indexing 16 of 100…");

    // Once indexing finishes and no unhydrated notice remains, the bar empties
    // but stays claimed, so the results pane keeps its height.
    unhydratedCount = 0;
    await act(async () => {
      documentIndexes.publish("search", indexing(100));
      documentIndexes.publish(
        "search",
        { indexedCount: 100, status: "ready", totalCount: 100 },
        { advance: true },
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(statusBar.textContent).toBe("");
    });
    expect(getStatusBar(view.container)).toBe(statusBar);
    expect(panel?.lastElementChild).toBe(
      view.container.querySelector(".search-item-table-wrap"),
    );
  });

  test("keeps error alerts at the top directly under the search toolbar", async () => {
    const documentIndexes = createFakeDocumentIndexes({
      search: { status: "idle" },
    });

    setupSearchMocks({
      documentIndexes,
      searchDocuments: async () => ({
        rows: [],
        totalCount: 0,
        unhydratedDocumentCount: 0,
      }),
    });

    const view = renderSearch();
    await act(async () => {
      documentIndexes.publish("search", {
        message: "index corrupted",
        status: "error",
      });
      await Promise.resolve();
    });

    const alert = await view.findByRole("alert");
    const panel = view.container.querySelector(".search-panel");
    const toolbar = view.container.querySelector(".search-toolbar");
    const statePanel = view.container.querySelector(".mini-app-state-panel");
    expect(alert.textContent).toBe("index corrupted");
    expect(toolbar?.nextElementSibling).toBe(alert);
    expect(alert.nextElementSibling).toBe(statePanel);
    expect(panel?.lastElementChild).toBe(statePanel);
    expect(getStatusBar(view.container).textContent).toBe("");
  });

  test("defers intermediate progress refreshes while an active search is still in flight", async () => {
    const documentIndexes = createFakeDocumentIndexes({
      search: { status: "idle" },
    });
    const pendingSearches: Array<
      ReturnType<typeof createDeferred<DocumentSearchResult>>
    > = [];
    let nowMs = 30_000;
    activeSpies.push(spyOn(Date, "now").mockImplementation(() => nowMs));

    setupSearchMocks({
      documentIndexes,
      searchDocuments: (input) => {
        if (input.query.trim().length === 0) {
          return Promise.resolve({
            rows: [],
            totalCount: 0,
            unhydratedDocumentCount: 0,
          });
        }
        const deferred = createDeferred<DocumentSearchResult>();
        pendingSearches.push(deferred);
        return deferred.promise;
      },
    });

    const view = renderSearch();
    await waitFor(() => {
      expect(documentIndexes.retainCount()).toBeGreaterThan(0);
    });
    act(() => {
      documentIndexes.publish("search", indexing(0));
    });

    fireEvent.change(view.getByRole("searchbox"), {
      target: { value: "passport" },
    });
    await waitFor(() => {
      expect(pendingSearches.length).toBe(1);
    });

    // Multiple progress refreshes past the throttle window while search #1 is
    // still in flight must not pile up extra SQL queries.
    act(() => {
      nowMs = 31_000;
      documentIndexes.publish("search", indexing(16));
      nowMs = 32_000;
      documentIndexes.publish("search", indexing(32));
    });
    expect(pendingSearches.length).toBe(1);

    // Once search #1 settles, exactly one catch-up refresh runs.
    await act(async () => {
      pendingSearches[0]?.resolve({
        rows: [],
        totalCount: 0,
        unhydratedDocumentCount: 0,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(pendingSearches.length).toBe(2);
    });
  });
});
