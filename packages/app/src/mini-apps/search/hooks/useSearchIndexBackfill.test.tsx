import { afterEach, describe, expect, spyOn, test } from "bun:test";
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
import {
  createFakeDocumentIndexes,
  type FakeDocumentIndexes,
} from "../../../../test/helpers/fakeDocumentIndexes";
import { createMiniApps } from "../../../../test/helpers/miniAppBusFixtures";
import { AppNavigationProvider } from "../../../navigation/AppNavigationProvider";
import * as TearleadsProvider from "../../../providers/sdk/TearleadsProvider";
import * as UserSystemContainersProvider from "../../../providers/system-bootstrap/UserSystemContainersProvider";
import { MiniAppBusProvider } from "../../shared/bus/bus";
import { useSearchModel } from "./useSearchModel";
import { useSearchScopeState } from "./useSearchScopeState";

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
  readonly documentIndexes: FakeDocumentIndexes;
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
        searchDocuments: async (input: { query: string }) => {
          options.onSearch?.(input);
          return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
        },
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

const INDEXING = (indexedCount: number, totalCount = 100) =>
  ({ indexedCount, status: "indexing", totalCount }) as const;
const READY = (count: number) =>
  ({ indexedCount: count, status: "ready", totalCount: count }) as const;

describe("useSearchIndexBackfill", () => {
  test("shows the SDK search index's state and retains it while mounted", async () => {
    const documentIndexes = createFakeDocumentIndexes({
      search: { status: "idle" },
    });
    setupBackfillMocks({ documentIndexes });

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
    expect(view.getByTestId("backfill").textContent).toBe("idle");
    expect(documentIndexes.retainCount()).toBeGreaterThan(0);

    act(() => {
      documentIndexes.publish("search", INDEXING(2, 10));
    });
    expect(view.getByTestId("backfill").textContent).toBe("indexing");

    act(() => {
      documentIndexes.publish("search", {
        message: "disk I/O error",
        status: "error",
      });
    });
    expect(view.getByTestId("backfill").textContent).toBe(
      "error:disk I/O error",
    );

    view.unmount();
    expect(documentIndexes.retainCount()).toBe(0);
  });

  test("re-runs the search when the index revision advances, and only then", async () => {
    const documentIndexes = createFakeDocumentIndexes();
    let searchCalls = 0;
    setupBackfillMocks({
      documentIndexes,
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
      expect(searchCalls).toBe(1);
    });

    // A pass that changed nothing hosts read leaves the query alone.
    act(() => {
      documentIndexes.publish("search", READY(0));
    });
    act(() => {
      documentIndexes.publish("search", READY(1), { advance: true });
    });
    await waitFor(() => {
      expect(searchCalls).toBe(2);
    });

    // The calendar index moving does not re-run a document search.
    act(() => {
      documentIndexes.publish("calendar", READY(3), { advance: true });
    });
    await Promise.resolve();
    expect(searchCalls).toBe(2);
  });

  test("refreshes active search queries while indexing progresses without re-running empty queries", async () => {
    const documentIndexes = createFakeDocumentIndexes({
      search: { status: "idle" },
    });
    let emptySearchCalls = 0;
    let activeSearchCalls = 0;

    setupBackfillMocks({
      documentIndexes,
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
      expect(emptySearchCalls).toBe(1);
    });

    // Progress ticks while the query is empty must not re-run empty queries.
    act(() => {
      documentIndexes.publish("search", INDEXING(0));
      nowMs = 10_050;
      documentIndexes.publish("search", INDEXING(16));
    });
    expect(emptySearchCalls).toBe(1);

    // Typing a query runs immediately while indexing is still in flight.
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
      documentIndexes.publish("search", INDEXING(32));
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
    // which must be cancelled cleanly when indexing finishes (no stray refresh).
    nowMs = 10_650;
    act(() => {
      documentIndexes.publish("search", INDEXING(48));
    });
    expect(pendingTimers.length).toBe(2);
    expect(pendingTimers[1]?.delay).toBe(400);
    expect(pendingTimers[1]?.cancelled).toBe(false);

    // Completing the pass cancels the pending timer and runs one final refresh.
    nowMs = 10_700;
    act(() => {
      documentIndexes.publish("search", INDEXING(100));
      documentIndexes.publish("search", READY(100), { advance: true });
    });
    expect(pendingTimers[1]?.cancelled).toBe(true);
    await waitFor(() => {
      expect(activeSearchCalls).toBe(3);
    });
    expect(emptySearchCalls).toBe(1);
  });

  test("cancels a pending progress throttle timer on unmount without firing", async () => {
    const documentIndexes = createFakeDocumentIndexes({
      search: { status: "idle" },
    });
    let nowMs = 20_000;
    activeSpies.push(spyOn(Date, "now").mockImplementation(() => nowMs));
    const pendingTimers = installBackfillTimerMock(400);
    setupBackfillMocks({ documentIndexes });

    function Probe() {
      const scope = useSearchScopeState();
      useSearchModel({ limit: 50, offset: 0, scope });
      return <div data-testid="probe" />;
    }

    const view = renderWithProviders(<Probe />);
    act(() => {
      documentIndexes.publish("search", INDEXING(0));
      nowMs = 20_050;
      documentIndexes.publish("search", INDEXING(16));
      nowMs = 20_150;
      documentIndexes.publish("search", INDEXING(32));
    });
    expect(pendingTimers.length).toBe(1);
    expect(pendingTimers[0]?.cancelled).toBe(false);

    view.unmount();
    expect(pendingTimers[0]?.cancelled).toBe(true);
  });
});
