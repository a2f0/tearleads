import { afterEach, expect, spyOn, test } from "bun:test";
import * as ClientSdk from "@tearleads/client-sdk";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  createDomainScope,
  type DocumentSummary,
  type PersistedDocumentListener,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItemValue,
  WindowStateProvider,
} from "@tearleads/windowing";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import * as DatabaseProvider from "../../providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../providers/system-bootstrap/UserSystemContainersProvider";
import * as ContactsStoreHook from "../../stores/contacts/useContactsStoreForContainer";
import * as SelfContactIdentityHook from "../../stores/contacts/useCurrentSelfContactIdentity";
import {
  FavoritesStorageProvider,
  useFavorites,
} from "../../stores/favorites/FavoritesProvider";
import {
  getFavoritesStorageKey,
  saveLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";
import { MiniAppBusProvider } from "../shared/bus/bus";
import { Favorites } from "./Favorites";
import { FAVORITES_LABELS } from "./labels";

const activeSpies: Array<{ mockRestore: () => void }> = [];

afterEach(() => {
  cleanup();
  while (activeSpies.length > 0) {
    activeSpies.pop()?.mockRestore();
  }
  globalThis.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

function makeNode(id: string, name: string): ContainerNode {
  return {
    createdAt: "2026-01-01T00:00:00.000Z",
    effectiveAccessLevel: "admin",
    icon: null,
    id,
    kind: "container",
    metadataDocumentId: null,
    name,
    organizationId: "org-1",
    parentId: null,
    syncState: syncedContainerDocumentObjectSyncState,
    systemSlot: null,
    updatedAt: "2026-02-01T00:00:00.000Z",
  };
}

const BUDGET_SUMMARY: DocumentSummary = {
  containerId: "work-folder",
  createdAt: "2026-01-05T00:00:00.000Z",
  documentId: "remote-budget",
  documentKind: "note",
  id: "doc-budget",
  title: "Q4 Budget",
  updatedAt: "2026-02-10T00:00:00.000Z",
};

function RefreshProbe() {
  const refreshItem = useWindowRefreshMenuItemValue();
  return (
    <button
      disabled={refreshItem?.disabled ?? true}
      onClick={() => refreshItem?.onClick()}
      type="button"
    >
      Refresh Probe ({refreshItem?.refreshing ? "busy" : "idle"})
    </button>
  );
}

function ShrinkFavoritesButton({
  removeIds,
}: {
  readonly removeIds: ReadonlyArray<string>;
}) {
  const { removeFavorite } = useFavorites();
  return (
    <button
      onClick={() => {
        for (const containerId of removeIds) {
          removeFavorite({ containerId, kind: "container" });
        }
      }}
      type="button"
    >
      Shrink Favorites
    </button>
  );
}

function createMutableRuntimeHarness(initial: {
  readonly containersReady: boolean;
  readonly documents?: ReadonlyMap<string, DocumentSummary>;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly refreshContainers?: () => Promise<void>;
  readonly signingFingerprint?: string;
}) {
  const listeners = new Set<() => void>();
  let containerSnapshot = {
    nodes: initial.nodes,
    ready: initial.containersReady,
  };
  let loadDocumentSummaryCalls = 0;
  let pendingSummaryLoad: Promise<DocumentSummary | null> | null = null;
  let refreshFn = initial.refreshContainers ?? (async () => undefined);
  let domainScope = createDomainScope();
  let signingFingerprint = initial.signingFingerprint ?? "fp-alice";
  const documents = initial.documents ?? new Map<string, DocumentSummary>();
  const contactsSnapshot = { entries: [], ready: true };

  const makeStore = () => ({
    getSnapshot: () => containerSnapshot,
    refresh: () => refreshFn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  let currentStore = makeStore();

  const documentQueries: Partial<ContainerDocumentQueries> = {
    listLinkedContainerIdsByDocumentIds: async () => new Map(),
    loadContainerDocumentSummary: async ({ containerId, documentId }) => {
      for (const summary of documents.values()) {
        if (
          summary.documentId === documentId &&
          summary.containerId === containerId
        ) {
          return summary;
        }
      }
      return null;
    },
    loadDocumentSummary: async (localId) => {
      loadDocumentSummaryCalls += 1;
      if (pendingSummaryLoad) {
        const nextPromise = pendingSummaryLoad;
        pendingSummaryLoad = null;
        return nextPromise;
      }
      return documents.get(localId) ?? null;
    },
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
    loadOrphanedDocumentSummary: async () => null,
  };

  const tearleads = {
    containerContents: {
      documentQueries: () => documentQueries,
    },
    deviceFirst: {
      open: () => ({ containerStore: currentStore }),
    },
  };

  let runtimeSnapshot = {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    },
    crypto: { signingFingerprint },
    infra: { blobStore: null, dbId: "db-1", dbStatus: "ready" },
    state: { containerId: "root-folder", domainScope, online: true },
    util: { logError: () => undefined },
  };

  const tearleadsSpy = spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
    tearleads as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
  );
  const runtimeSpy = spyOn(
    TearleadsProvider,
    "useTearleadsRuntime",
  ).mockImplementation(
    () =>
      runtimeSnapshot as unknown as ReturnType<
        typeof TearleadsProvider.useTearleadsRuntime
      >,
  );
  activeSpies.push(
    tearleadsSpy,
    runtimeSpy,
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as ReturnType<typeof SystemBootstrapProvider.useSystemBootstrap>),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      status: "ready",
      waitingForAnotherTab: false,
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
    spyOn(ContactsStoreHook, "useContactsStoreForContainer").mockReturnValue({
      getSnapshot: () => contactsSnapshot,
      subscribe: () => () => undefined,
    } as unknown as ReturnType<
      typeof ContactsStoreHook.useContactsStoreForContainer
    >),
    spyOn(
      SelfContactIdentityHook,
      "useCurrentSelfContactIdentity",
    ).mockReturnValue({ status: "pending" }),
  );

  return {
    getLoadDocumentSummaryCalls: () => loadDocumentSummaryCalls,
    setNextDocumentSummaryLoad: (promise: Promise<DocumentSummary | null>) => {
      pendingSummaryLoad = promise;
    },
    rotateScope: (next: {
      readonly refreshContainers: () => Promise<void>;
      readonly signingFingerprint: string;
    }) => {
      domainScope = createDomainScope();
      signingFingerprint = next.signingFingerprint;
      refreshFn = next.refreshContainers;
      currentStore = makeStore();
      runtimeSnapshot = {
        ...runtimeSnapshot,
        crypto: { signingFingerprint },
        state: { ...runtimeSnapshot.state, domainScope },
      };
    },
    setContainersReady: (nodes: ReadonlyArray<ContainerNode>) => {
      containerSnapshot = { nodes, ready: true };
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

function renderHarness(options?: {
  readonly extra?: React.ReactNode;
  readonly scopeId?: string;
}) {
  const scopeId = options?.scopeId ?? "fp-alice";
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <FavoritesStorageProvider scopeId={scopeId}>
            <WithWindowToolbar>
              <RefreshProbe />
              {options?.extra ?? null}
              <Favorites />
            </WithWindowToolbar>
          </FavoritesStorageProvider>
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
}

test("waits for containersReady before resolving pinned documents on cold boot", async () => {
  const workNode = makeNode("work-folder", "Work");
  saveLocalFavorites(getFavoritesStorageKey("fp-alice"), [
    {
      addedAt: "2026-02-01T00:00:00.000Z",
      id: BUDGET_SUMMARY.id,
      kind: "document",
    },
  ]);
  const harness = createMutableRuntimeHarness({
    containersReady: false,
    documents: new Map([[BUDGET_SUMMARY.id, BUDGET_SUMMARY]]),
    nodes: [],
  });

  const view = renderHarness();
  expect(view.getByText(FAVORITES_LABELS.loadingLabel)).toBeTruthy();
  expect(
    view.queryByRole("button", { name: FAVORITES_LABELS.emptyListLink }),
  ).toBeNull();
  expect(harness.getLoadDocumentSummaryCalls()).toBe(0);

  act(() => {
    harness.setContainersReady([workNode]);
  });

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Q4 Budget" })).toBeTruthy();
  });
  expect(harness.getLoadDocumentSummaryCalls()).toBe(1);
});

test("clears in-flight container refresh indicator across scope switches", async () => {
  const workNode = makeNode("work-folder", "Work");
  saveLocalFavorites(getFavoritesStorageKey("fp-alice"), [
    {
      addedAt: "2026-02-01T00:00:00.000Z",
      id: workNode.id,
      kind: "container",
    },
  ]);
  const firstRefresh = Promise.withResolvers<void>();
  const harness = createMutableRuntimeHarness({
    containersReady: true,
    nodes: [workNode],
    refreshContainers: () => firstRefresh.promise,
    signingFingerprint: "fp-alice",
  });

  const view = renderHarness({ scopeId: "fp-alice" });
  fireEvent.click(view.getByRole("button", { name: "Refresh Probe (idle)" }));
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Refresh Probe (busy)" }),
    ).toBeTruthy();
  });

  harness.rotateScope({
    refreshContainers: async () => undefined,
    signingFingerprint: "fp-bob",
  });
  const miniApps = createMiniApps(() => null);
  view.rerender(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <FavoritesStorageProvider scopeId="fp-bob">
            <WithWindowToolbar>
              <RefreshProbe />
              <Favorites />
            </WithWindowToolbar>
          </FavoritesStorageProvider>
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );

  expect(
    view.getByRole("button", { name: "Refresh Probe (idle)" }),
  ).toBeTruthy();

  firstRefresh.resolve();
  await Promise.resolve();
  expect(
    view.getByRole("button", { name: "Refresh Probe (idle)" }),
  ).toBeTruthy();
});

test("clamps virtual row offset when a scrolled favorites list shrinks", async () => {
  const nodes = Array.from({ length: 60 }, (_, index) =>
    makeNode(
      `folder-${String(index + 1).padStart(2, "0")}`,
      `Folder ${String(index + 1).padStart(2, "0")}`,
    ),
  );
  saveLocalFavorites(
    getFavoritesStorageKey("fp-alice"),
    nodes.map((node) => ({
      addedAt: "2026-02-01T00:00:00.000Z",
      id: node.id,
      kind: "container" as const,
    })),
  );
  createMutableRuntimeHarness({
    containersReady: true,
    nodes,
  });

  const removeIds = nodes.slice(3).map((node) => node.id);
  const view = renderHarness({
    extra: <ShrinkFavoritesButton removeIds={removeIds} />,
  });

  const frame = view.container.querySelector(".favorites-item-table-wrap");
  expect(frame).toBeTruthy();
  if (!frame) {
    throw new Error("Missing favorites table frame");
  }
  frame.scrollTop = 1800;
  fireEvent.scroll(frame);

  await waitFor(() => {
    expect(view.queryByRole("button", { name: "Folder 01" })).toBeNull();
  });

  fireEvent.click(view.getByRole("button", { name: "Shrink Favorites" }));

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Folder 01" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Folder 02" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Folder 03" })).toBeTruthy();
  });
});

test("ignores unrelated persisted documents and keeps background reloads quiet while manual refresh stays busy", async () => {
  const listeners = new Set<PersistedDocumentListener>();
  activeSpies.push(
    spyOn(ClientSdk, "subscribeToPersistedDocuments").mockImplementation(
      (_scope, listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    ),
  );
  const emitDocument = (summary: DocumentSummary) =>
    act(() => {
      for (const listener of listeners) {
        listener(summary, { placementChanged: false });
      }
    });

  saveLocalFavorites(getFavoritesStorageKey("fp-alice"), [
    {
      addedAt: "2026-02-01T00:00:00.000Z",
      id: BUDGET_SUMMARY.id,
      kind: "document",
    },
  ]);
  const documents = new Map([[BUDGET_SUMMARY.id, BUDGET_SUMMARY]]);
  const harness = createMutableRuntimeHarness({
    containersReady: true,
    documents,
    nodes: [makeNode("work-folder", "Work")],
  });

  const view = renderHarness();
  const refreshButton = (state: "busy" | "idle") =>
    view.getByRole("button", { name: `Refresh Probe (${state})` });
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Q4 Budget" })).toBeTruthy(),
  );
  expect(harness.getLoadDocumentSummaryCalls()).toBe(1);
  expect(listeners.size).toBe(1);

  // An unrelated write must not reload even past DOCUMENT_SUBSCRIPTION_FLUSH_MS (150ms).
  emitDocument({ ...BUDGET_SUMMARY, id: "doc-unrelated", title: "Other" });
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(harness.getLoadDocumentSummaryCalls()).toBe(1);
  expect(refreshButton("idle")).toBeTruthy();

  // Manual Refresh keeps Refresh Probe busy while its document reload is in flight.
  const manualLoad = Promise.withResolvers<DocumentSummary | null>();
  harness.setNextDocumentSummaryLoad(manualLoad.promise);
  fireEvent.click(refreshButton("idle"));
  await waitFor(() => {
    expect(harness.getLoadDocumentSummaryCalls()).toBe(2);
    expect(refreshButton("busy")).toBeTruthy();
  });
  await act(async () => {
    manualLoad.resolve(BUDGET_SUMMARY);
    await manualLoad.promise;
  });
  await waitFor(() => expect(refreshButton("idle")).toBeTruthy());

  // Updating the favorited document reloads quietly without flipping Refresh busy.
  const updatedBudget: DocumentSummary = {
    ...BUDGET_SUMMARY,
    title: "Q4 Budget Final",
  };
  documents.set(BUDGET_SUMMARY.id, updatedBudget);
  const nextSummaryLoad = Promise.withResolvers<DocumentSummary | null>();
  harness.setNextDocumentSummaryLoad(nextSummaryLoad.promise);
  emitDocument(updatedBudget);
  await waitFor(() => expect(harness.getLoadDocumentSummaryCalls()).toBe(3));
  expect(refreshButton("idle")).toBeTruthy();

  await act(async () => {
    nextSummaryLoad.resolve(updatedBudget);
    await nextSummaryLoad.promise;
  });
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Q4 Budget Final" })).toBeTruthy(),
  );
  expect(refreshButton("idle")).toBeTruthy();
});
