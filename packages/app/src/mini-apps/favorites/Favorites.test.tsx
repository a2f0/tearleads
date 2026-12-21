import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  createDomainScope,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  useMiniAppRouteSegments,
  useWindowRefreshMenuItemValue,
  WindowStateProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { AppNavigationTestProvider } from "../../../test/helpers/appNavigationTestProvider";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import { useAppNavigationState } from "../../navigation/AppNavigationProvider";
import * as DatabaseProvider from "../../providers/db/DatabaseProvider";
import * as TearleadsProvider from "../../providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../providers/system-bootstrap/UserSystemContainersProvider";
import * as ContactsStoreHook from "../../stores/contacts/useContactsStoreForContainer";
import * as SelfContactIdentityHook from "../../stores/contacts/useCurrentSelfContactIdentity";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../stores/explorer/orphanedDocuments";
import {
  FavoritesStorageProvider,
  useFavorites,
} from "../../stores/favorites/FavoritesProvider";
import { MINI_APP_TITLES } from "../catalog";
import { MiniAppBusProvider, useMiniAppMessage } from "../shared/bus/bus";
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

const ROOT_NODE: ContainerNode = {
  createdAt: "2026-01-01T00:00:00.000Z",
  effectiveAccessLevel: "admin",
  icon: null,
  id: "root-folder",
  kind: "container",
  metadataDocumentId: null,
  name: "Home",
  organizationId: "org-1",
  parentId: null,
  syncState: syncedContainerDocumentObjectSyncState,
  systemSlot: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const WORK_NODE: ContainerNode = {
  ...ROOT_NODE,
  icon: "briefcase",
  id: "work-folder",
  name: "Work",
  parentId: "root-folder",
  updatedAt: "2026-02-01T00:00:00.000Z",
};

const BUDGET_SUMMARY: DocumentSummary = {
  containerId: "work-folder",
  createdAt: "2026-01-05T00:00:00.000Z",
  documentId: "remote-budget",
  documentKind: "note",
  id: "doc-budget",
  title: "Q4 Budget",
  updatedAt: "2026-02-10T00:00:00.000Z",
};

const ORPHAN_SUMMARY: DocumentSummary = {
  containerId: null,
  documentId: "remote-orphan",
  documentKind: "note",
  id: "doc-orphan",
  title: "Recovered Note",
  updatedAt: "2026-02-11T00:00:00.000Z",
};

const HIDDEN_PROFILE_SUMMARY: DocumentSummary = {
  containerId: "work-folder",
  documentId: "remote-profile",
  documentKind: "organization_profile",
  id: "doc-profile",
  title: "Org Profile",
  updatedAt: "2026-02-12T00:00:00.000Z",
};

function setupFavoritesRuntimeMocks(options: {
  readonly documents?: ReadonlyMap<string, DocumentSummary>;
  readonly loadDocumentError?: Error | undefined;
  readonly nodes?: ReadonlyArray<ContainerNode>;
  readonly orphaned?: ReadonlyMap<string, DocumentSummary>;
  readonly refreshContainers?: (() => Promise<void>) | undefined;
}) {
  const domainScope = createDomainScope();
  const documents = options.documents ?? new Map();
  const orphaned = options.orphaned ?? new Map();
  const nodes = options.nodes ?? [ROOT_NODE, WORK_NODE];
  const containerSnapshot = { nodes, ready: true };
  const containerStore = {
    getSnapshot: () => containerSnapshot,
    refresh: options.refreshContainers ?? (async () => undefined),
    subscribe: () => () => undefined,
  };
  const contactsSnapshot = { entries: [], ready: true };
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
      if (options.loadDocumentError) {
        throw options.loadDocumentError;
      }
      return documents.get(localId) ?? null;
    },
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
    loadOrphanedDocumentSummary: async ({ localId }) =>
      orphaned.get(localId) ?? null,
  };
  const tearleads = {
    containerContents: {
      documentQueries: () => documentQueries,
    },
    deviceFirst: {
      open: () => ({ containerStore }),
    },
  };
  const runtimeSnapshot = {
    auth: {
      authToken: "token",
      isAuthenticated: true,
      organizationId: "org-1",
      userId: "user-1",
    },
    crypto: {
      signingFingerprint: "fp-alice",
    },
    infra: {
      blobStore: null,
      dbId: "db-1",
      dbStatus: "ready",
    },
    state: {
      containerId: "root-folder",
      documentContainerId: "root-folder",
      domainScope,
      online: true,
    },
    util: {
      logError: () => undefined,
    },
  };

  activeSpies.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue(
      tearleads as unknown as ReturnType<typeof TearleadsProvider.useTearleads>,
    ),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockReturnValue(
      runtimeSnapshot as unknown as ReturnType<
        typeof TearleadsProvider.useTearleadsRuntime
      >,
    ),
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as ReturnType<typeof SystemBootstrapProvider.useSystemBootstrap>),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      status: "ready",
      engineWait: null,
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
    ).mockReturnValue({
      status: "pending",
    }),
  );
}

function ExplorerRouteProbe() {
  const explorerRoute = useMiniAppRouteSegments("explorer");
  const [focusedContainers, setFocusedContainers] = useState<string[]>([]);
  useMiniAppMessage("explorer", (message) => {
    if (message.type === "focus-container-contents") {
      setFocusedContainers((current) => [...current, message.containerId]);
    }
  });
  return (
    <>
      <output data-testid="explorer-route">
        {explorerRoute.pathSegments.join("/")}
      </output>
      <output data-testid="explorer-focus-messages">
        {focusedContainers.join(",")}
      </output>
    </>
  );
}

function ActiveAppProbe() {
  const { route } = useAppNavigationState();
  return <output data-testid="active-app">{route.appId ?? ""}</output>;
}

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

function AddFavoritesButtons() {
  const { addFavorite } = useFavorites();
  return (
    <div>
      <button
        onClick={() =>
          addFavorite({ containerId: "work-folder", kind: "container" })
        }
        type="button"
      >
        Pin Work Folder
      </button>
      <button
        onClick={() => addFavorite({ kind: "document", localId: "doc-budget" })}
        type="button"
      >
        Pin Budget Doc
      </button>
      <button
        onClick={() => addFavorite({ kind: "document", localId: "doc-orphan" })}
        type="button"
      >
        Pin Orphan Doc
      </button>
      <button
        onClick={() =>
          addFavorite({ kind: "document", localId: "doc-profile" })
        }
        type="button"
      >
        Pin Hidden Doc
      </button>
    </div>
  );
}

function renderFavoritesHarness() {
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationTestProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <FavoritesStorageProvider scopeId="favorites-test">
            <WithWindowToolbar>
              <AddFavoritesButtons />
              <ActiveAppProbe />
              <ExplorerRouteProbe />
              <RefreshProbe />
              <Favorites />
            </WithWindowToolbar>
          </FavoritesStorageProvider>
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>,
  );
}

test("the empty list names Explorer by its catalog title and links to it", async () => {
  setupFavoritesRuntimeMocks({ documents: new Map(), nodes: [ROOT_NODE] });

  const view = renderFavoritesHarness();
  const link = view.getByRole("button", { name: MINI_APP_TITLES.explorer });
  expect(link.closest("td")?.textContent).toBe(
    `No favorites yet. Add a folder or document from ${MINI_APP_TITLES.explorer}.`,
  );

  expect(view.getByTestId("active-app").textContent).not.toBe("explorer");

  fireEvent.click(link);
  await waitFor(() => {
    expect(view.getByTestId("active-app").textContent).toBe("explorer");
  });
});

test("defaults to compact rows, cycles the three-way view switcher, resolves pinned items, opens in Explorer, and removes favorites", async () => {
  setupFavoritesRuntimeMocks({
    documents: new Map([[BUDGET_SUMMARY.id, BUDGET_SUMMARY]]),
    nodes: [ROOT_NODE, WORK_NODE],
  });

  const view = renderFavoritesHarness();

  expect(
    view.getByRole("button", { name: FAVORITES_LABELS.emptyListLink }),
  ).toBeTruthy();
  expect(
    view.container
      .querySelector(".favorites-item-table-wrap")
      ?.getAttribute("data-item-view"),
  ).toBe("rows");

  // Cycle the 3-way view switcher: rows -> large-rows -> grid -> rows.
  fireEvent.click(
    await view.findByRole("button", {
      name: `Toolbar ${FAVORITES_LABELS.itemViewSwitchToLargeRows}`,
    }),
  );
  expect(
    view.container
      .querySelector(".favorites-item-table-wrap")
      ?.getAttribute("data-item-view"),
  ).toBe("large-rows");

  fireEvent.click(
    await view.findByRole("button", {
      name: `Toolbar ${FAVORITES_LABELS.itemViewSwitchToGrid}`,
    }),
  );
  expect(
    view.container
      .querySelector(".favorites-item-grid-frame")
      ?.getAttribute("data-item-view"),
  ).toBe("grid");

  fireEvent.click(
    await view.findByRole("button", {
      name: `Toolbar ${FAVORITES_LABELS.itemViewSwitchToRows}`,
    }),
  );
  expect(
    view.container
      .querySelector(".favorites-item-table-wrap")
      ?.getAttribute("data-item-view"),
  ).toBe("rows");

  // Pin a container and a document; both appear immediately in Favorites.
  fireEvent.click(view.getByRole("button", { name: "Pin Work Folder" }));
  fireEvent.click(view.getByRole("button", { name: "Pin Budget Doc" }));

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Work" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Q4 Budget" })).toBeTruthy();
  });
  expect(view.getByText("2 items")).toBeTruthy();

  // Clicking the folder opens it in Explorer and asks Explorer to focus its contents.
  fireEvent.click(view.getByRole("button", { name: "Work" }));
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/work-folder",
    );
    expect(view.getByTestId("explorer-focus-messages").textContent).toBe(
      "work-folder",
    );
  });

  // Clicking the document opens it in Explorer inside its container.
  fireEvent.click(view.getByRole("button", { name: "Q4 Budget" }));
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "containers/work-folder/documents/doc-budget",
    );
  });

  // Open containing folder via the document row menu.
  fireEvent.click(view.getByRole("button", { name: "Actions for Q4 Budget" }));
  fireEvent.click(
    view.getByRole("button", {
      name: FAVORITES_LABELS.openContainingFolderAction,
    }),
  );
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/work-folder",
    );
    expect(view.getByTestId("explorer-focus-messages").textContent).toBe(
      "work-folder,work-folder",
    );
  });

  // Removing the document via the row actions menu removes it from Favorites.
  fireEvent.click(view.getByRole("button", { name: "Actions for Q4 Budget" }));
  fireEvent.click(
    view.getByRole("button", {
      name: FAVORITES_LABELS.removeFromFavoritesAction,
    }),
  );

  await waitFor(() => {
    expect(view.queryByRole("button", { name: "Q4 Budget" })).toBeNull();
  });
  expect(view.getByText("1 item")).toBeTruthy();
});

test("filters hidden documents, routes verified orphans through recovery, surfaces load failures, and tracks container refresh", async () => {
  const containerRefresh: { resolve: (() => void) | null } = { resolve: null };
  setupFavoritesRuntimeMocks({
    documents: new Map([
      [ORPHAN_SUMMARY.id, ORPHAN_SUMMARY],
      [HIDDEN_PROFILE_SUMMARY.id, HIDDEN_PROFILE_SUMMARY],
    ]),
    nodes: [ROOT_NODE, WORK_NODE],
    orphaned: new Map([[ORPHAN_SUMMARY.id, ORPHAN_SUMMARY]]),
    refreshContainers: () =>
      new Promise<void>((resolve) => {
        containerRefresh.resolve = resolve;
      }),
  });

  const view = renderFavoritesHarness();
  fireEvent.click(view.getByRole("button", { name: "Pin Work Folder" }));
  fireEvent.click(view.getByRole("button", { name: "Pin Orphan Doc" }));
  fireEvent.click(view.getByRole("button", { name: "Pin Hidden Doc" }));

  await waitFor(() => {
    expect(view.getByRole("button", { name: "Recovered Note" })).toBeTruthy();
  });
  expect(view.queryByRole("button", { name: "Org Profile" })).toBeNull();

  // Clicking a verified orphan routes through Explorer's Recovery collection.
  fireEvent.click(view.getByRole("button", { name: "Recovered Note" }));
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      `containers/${EXPLORER_ORPHANED_DOCUMENTS_ID}/documents/doc-orphan`,
    );
  });

  // Refresh tracks in-flight container refresh even after documents settle.
  const refreshButton = view.getByRole("button", {
    name: "Refresh Probe (idle)",
  });
  fireEvent.click(refreshButton);
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Refresh Probe (busy)" }),
    ).toBeTruthy();
  });
  containerRefresh.resolve?.();
  await waitFor(() => {
    expect(
      view.getByRole("button", { name: "Refresh Probe (idle)" }),
    ).toBeTruthy();
  });
  view.unmount();

  // Document load failure surfaces the error message.
  setupFavoritesRuntimeMocks({
    loadDocumentError: new Error("Failed reading favorites"),
    nodes: [ROOT_NODE, WORK_NODE],
  });
  const failingView = renderFavoritesHarness();
  fireEvent.click(failingView.getByRole("button", { name: "Pin Budget Doc" }));
  await waitFor(() => {
    expect(failingView.getByText("Failed reading favorites")).toBeTruthy();
  });
});
