import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as ClientSdk from "@tearleads/client-sdk";
import {
  type ContainerNode,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { WindowStateProvider } from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import { AppNavigationProvider } from "../../../navigation/AppNavigationProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import * as UserSystemContainersProvider from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import { MiniAppBusProvider } from "../../bus";
import { useSearchModel } from "./useSearchModel";
import { useSearchScopeState } from "./useSearchScopeState";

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
  id: "root",
  kind: "container",
  metadataDocumentId: null,
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  systemSlot: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  window.history.replaceState(null, "", "/");
});

function setupBackfillMocks(options: {
  readonly ensureDocumentSearchIndex: (args: {
    readonly onProgress?: (progress: {
      indexedCount: number;
      totalCount: number;
    }) => void;
    readonly signal?: AbortSignal;
  }) => Promise<{
    aborted: boolean;
    indexedCount: number;
    indexedThisRun: number;
    totalCount: number;
  }>;
  readonly onSearch?: () => void;
}) {
  const loggedErrors: Array<{ error: unknown; message: string }> = [];
  const storeSnapshot = { nodes: [ROOT_NODE], ready: true };
  const containerStore = {
    getSnapshot: () => storeSnapshot,
    subscribe: () => () => undefined,
  };
  const domainScope = {};

  activeSpies.push(
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
  );
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue({
      auth: { organizationId: "org-1" },
      infra: { dbStatus: "ready" },
      state: { domainScope, online: true },
      util: {
        logError: (message: string, error?: unknown) => {
          loggedErrors.push({ error, message });
        },
      },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleadsRuntime>),
  );
  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: {
        documentQueries: () => ({}),
        ensureDocumentSearchIndex: options.ensureDocumentSearchIndex,
        searchDocuments: async () => {
          options.onSearch?.();
          return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
        },
      },
      deviceFirst: { open: () => ({ containerStore }) },
      documents: { getDocumentAttachmentBytes: async () => null },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );

  return { loggedErrors };
}

function renderWithProviders(ui: React.ReactElement) {
  const happyDomWindow = window as typeof window & {
    happyDOM?: { setURL: (url: string) => void };
  };
  happyDomWindow.happyDOM?.setURL("http://localhost/app/search");
  window.history.replaceState(null, "", "/app/search");
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>{ui}</MiniAppBusProvider>
      </AppNavigationProvider>
    </WindowStateProvider>,
  );
}

describe("useSearchIndexBackfill", () => {
  test("transitions backfill state out of indexing when backfill fails after progress", async () => {
    const backfillDeferred = createDeferred<{
      aborted: boolean;
      indexedCount: number;
      indexedThisRun: number;
      totalCount: number;
    }>();
    let emitProgress:
      | ((progress: { indexedCount: number; totalCount: number }) => void)
      | undefined;

    const { loggedErrors } = setupBackfillMocks({
      ensureDocumentSearchIndex: ({ onProgress }) => {
        emitProgress = onProgress;
        return backfillDeferred.promise;
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      const model = useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <output data-testid="backfill">
          {model.backfillState.status === "error"
            ? `error:${model.backfillState.message}`
            : model.backfillState.status}
        </output>
      );
    }

    const view = renderWithProviders(<Probe />);
    await waitFor(() => {
      expect(emitProgress).toBeDefined();
    });

    act(() => {
      emitProgress?.({ indexedCount: 2, totalCount: 10 });
    });
    expect(view.getByTestId("backfill").textContent).toBe("indexing");

    await act(async () => {
      backfillDeferred.reject(new Error("disk I/O error"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.getByTestId("backfill").textContent).toBe(
        "error:disk I/O error",
      );
    });
    expect(loggedErrors.length).toBe(1);
  });

  test("re-indexes incrementally on live persisted document updates and window focus", async () => {
    let persistedListener: (() => void) | undefined;
    activeSpies.push(
      spyOn(ClientSdk, "subscribeToPersistedDocuments").mockImplementation(
        (_scope, listener) => {
          persistedListener = () =>
            listener(
              {
                containerId: "root",
                documentId: "doc-1",
                documentKind: "note",
                id: "local-1",
                title: "Edited",
                updatedAt: "2026-01-02T00:00:00.000Z",
              },
              { placementChanged: false },
            );
          return () => {
            persistedListener = undefined;
          };
        },
      ),
    );

    let ensureCalls = 0;
    let searchCalls = 0;
    setupBackfillMocks({
      ensureDocumentSearchIndex: async () => {
        ensureCalls += 1;
        return {
          aborted: false,
          indexedCount: 1,
          indexedThisRun: ensureCalls === 2 ? 1 : 0,
          totalCount: 1,
        };
      },
      onSearch: () => {
        searchCalls += 1;
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return <div data-testid="probe" />;
    }

    renderWithProviders(<Probe />);
    await waitFor(() => {
      expect(ensureCalls).toBe(1);
      expect(searchCalls).toBe(1);
    });

    await act(async () => {
      persistedListener?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(ensureCalls).toBe(2);
      expect(searchCalls).toBe(2);
    });

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(ensureCalls).toBe(3);
      expect(searchCalls).toBe(3);
    });
  });

  test("refreshes active search queries while indexing progresses without re-running empty queries", async () => {
    const backfillDeferred = createDeferred<{
      aborted: boolean;
      indexedCount: number;
      indexedThisRun: number;
      totalCount: number;
    }>();
    let emitProgress:
      | ((progress: { indexedCount: number; totalCount: number }) => void)
      | undefined;
    let emptySearchCalls = 0;
    let activeSearchCalls = 0;

    const storeSnapshot = { nodes: [ROOT_NODE], ready: true };
    const containerStore = {
      getSnapshot: () => storeSnapshot,
      subscribe: () => () => undefined,
    };
    const domainScope = {};
    activeSpies.push(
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
          ensureDocumentSearchIndex: ({
            onProgress,
          }: {
            onProgress?: (progress: {
              indexedCount: number;
              totalCount: number;
            }) => void;
          }) => {
            emitProgress = onProgress;
            return backfillDeferred.promise;
          },
          searchDocuments: async (input: { query: string }) => {
            if (input.query.trim().length === 0) {
              emptySearchCalls += 1;
            } else {
              activeSearchCalls += 1;
            }
            return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
          },
        },
        deviceFirst: { open: () => ({ containerStore }) },
        documents: { getDocumentAttachmentBytes: async () => null },
      } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
    );

    function Probe() {
      const scope = useSearchScopeState();
      const model = useSearchModel({ limit: 50, offset: 0, scope });
      return (
        <input
          aria-label="query"
          onChange={(event) => model.setQuery(event.target.value)}
          value={model.query}
        />
      );
    }

    const view = renderWithProviders(<Probe />);
    await waitFor(() => {
      expect(emitProgress).toBeDefined();
      expect(emptySearchCalls).toBe(1);
    });

    // Progress ticks while the query is empty must not re-run empty queries.
    act(() => {
      emitProgress?.({ indexedCount: 0, totalCount: 100 });
      emitProgress?.({ indexedCount: 16, totalCount: 100 });
    });
    expect(emptySearchCalls).toBe(1);

    // Typing a query runs immediately while backfill is still in flight.
    fireEvent.change(view.getByLabelText("query"), {
      target: { value: "budget" },
    });
    await waitFor(() => {
      expect(activeSearchCalls).toBe(1);
    });

    // Subsequent batch progress refreshes the active query after the throttle window.
    const nowSpy = spyOn(Date, "now").mockReturnValue(Date.now() + 1_000);
    activeSpies.push(nowSpy);
    act(() => {
      emitProgress?.({ indexedCount: 32, totalCount: 100 });
    });
    await waitFor(() => {
      expect(activeSearchCalls).toBe(2);
    });

    // Completing backfill runs one final refresh for the active query.
    await act(async () => {
      emitProgress?.({ indexedCount: 100, totalCount: 100 });
      backfillDeferred.resolve({
        aborted: false,
        indexedCount: 100,
        indexedThisRun: 100,
        totalCount: 100,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(activeSearchCalls).toBe(3);
    });
    expect(emptySearchCalls).toBe(1);
  });
});
