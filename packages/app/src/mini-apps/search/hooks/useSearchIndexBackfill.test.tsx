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
import { MiniAppBusProvider } from "../../shared/bus/bus";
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
  readonly onSearch?: (input: { query: string }) => void;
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
        searchDocuments: async (input: { query: string }) => {
          options.onSearch?.(input);
          return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
        },
      },
      deviceFirst: { open: () => ({ containerStore }) },
      documents: { getDocumentAttachmentBytes: async () => null },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
  );

  return { loggedErrors };
}

function installBackfillTimerMock(expectedDelayMs: number) {
  const pendingTimers: Array<{
    readonly callback: () => void;
    cancelled: boolean;
    readonly delay: number;
  }> = [];
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  // Wrap globals directly instead of spyOn(globalThis, "setTimeout"): Bun's
  // spyOn sets `_isMockFunction = true`, which causes @testing-library/react's
  // jestFakeTimersAreEnabled() to call jest.advanceTimersByTime(0) without
  // active fake timers.
  globalThis.setTimeout = ((
    callback: TimerHandler,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof callback === "function" && delay === expectedDelayMs) {
      const entry = {
        callback: () => {
          callback(...args);
        },
        cancelled: false,
        delay,
      };
      pendingTimers.push(entry);
      return entry as unknown as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((
    handle: ReturnType<typeof setTimeout> | undefined,
  ) => {
    const entry = pendingTimers.find(
      (candidate) =>
        (candidate as unknown as ReturnType<typeof setTimeout>) === handle,
    );
    if (entry) {
      entry.cancelled = true;
      return;
    }
    originalClearTimeout(handle);
  }) as typeof clearTimeout;
  activeSpies.push({
    mockRestore: () => {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    },
  });
  return pendingTimers;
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

    setupBackfillMocks({
      ensureDocumentSearchIndex: ({ onProgress }) => {
        emitProgress = onProgress;
        return backfillDeferred.promise;
      },
      onSearch: (input) => {
        if (input.query.trim().length === 0) {
          emptySearchCalls += 1;
        } else {
          activeSearchCalls += 1;
        }
      },
    });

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

    let nowMs = 10_000;
    activeSpies.push(spyOn(Date, "now").mockImplementation(() => nowMs));

    const view = renderWithProviders(<Probe />);
    await waitFor(() => {
      expect(emitProgress).toBeDefined();
      expect(emptySearchCalls).toBe(1);
    });

    // Progress ticks while the query is empty must not re-run empty queries.
    act(() => {
      emitProgress?.({ indexedCount: 0, totalCount: 100 });
      nowMs = 10_050;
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

    // Subsequent batch progress within the throttle window schedules a delayed
    // refresh instead of firing immediately, then flushes once the timer elapses.
    const pendingTimers = installBackfillTimerMock(400);

    nowMs = 10_150;
    act(() => {
      emitProgress?.({ indexedCount: 32, totalCount: 100 });
    });
    expect(activeSearchCalls).toBe(1);
    expect(pendingTimers.length).toBe(1);
    expect(pendingTimers[0]?.delay).toBe(400);
    expect(pendingTimers[0]?.cancelled).toBe(false);

    nowMs = 10_550;
    act(() => {
      pendingTimers[0]?.callback();
    });
    await waitFor(() => {
      expect(activeSearchCalls).toBe(2);
    });

    // A later batch inside the next throttle window schedules a second timer,
    // which must be cancelled cleanly when backfill finishes (no stray refresh).
    nowMs = 10_650;
    act(() => {
      emitProgress?.({ indexedCount: 48, totalCount: 100 });
    });
    expect(pendingTimers.length).toBe(2);
    expect(pendingTimers[1]?.delay).toBe(400);
    expect(pendingTimers[1]?.cancelled).toBe(false);

    // Completing backfill cancels the pending timer and runs one final refresh.
    nowMs = 10_700;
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
    expect(pendingTimers[1]?.cancelled).toBe(true);
    await waitFor(() => {
      expect(activeSearchCalls).toBe(3);
    });
    expect(emptySearchCalls).toBe(1);
  });

  test("cancels a pending progress throttle timer on unmount without firing", async () => {
    const backfillDeferred = createDeferred<{
      aborted: boolean;
      indexedCount: number;
      indexedThisRun: number;
      totalCount: number;
    }>();
    let emitProgress:
      | ((progress: { indexedCount: number; totalCount: number }) => void)
      | undefined;
    let nowMs = 20_000;
    activeSpies.push(spyOn(Date, "now").mockImplementation(() => nowMs));
    const pendingTimers = installBackfillTimerMock(400);
    setupBackfillMocks({
      ensureDocumentSearchIndex: ({ onProgress }) => {
        emitProgress = onProgress;
        return backfillDeferred.promise;
      },
    });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return <div data-testid="probe" />;
    }

    const view = renderWithProviders(<Probe />);
    await waitFor(() => {
      expect(emitProgress).toBeDefined();
    });
    act(() => {
      emitProgress?.({ indexedCount: 0, totalCount: 100 });
      nowMs = 20_050;
      emitProgress?.({ indexedCount: 16, totalCount: 100 });
      nowMs = 20_150;
      emitProgress?.({ indexedCount: 32, totalCount: 100 });
    });
    expect(pendingTimers.length).toBe(1);
    expect(pendingTimers[0]?.cancelled).toBe(false);

    view.unmount();
    expect(pendingTimers[0]?.cancelled).toBe(true);
  });
});
