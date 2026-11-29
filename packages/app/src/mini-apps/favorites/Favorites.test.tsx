import { afterEach, expect, spyOn, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  useMiniAppRouteSegments,
  WindowStateProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createMiniApps } from "../../../test/helpers/miniAppBusFixtures";
import { WithWindowToolbar } from "../../../test/helpers/windowToolbarProbe";
import { AppNavigationProvider } from "../../navigation/AppNavigationProvider";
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
import { MiniAppBusProvider } from "../bus";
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

function setupFavoritesRuntimeMocks(options: {
  readonly documents?: ReadonlyMap<string, DocumentSummary>;
  readonly nodes?: ReadonlyArray<ContainerNode>;
}) {
  const domainScope = {};
  const documents = options.documents ?? new Map();
  const nodes = options.nodes ?? [ROOT_NODE, WORK_NODE];
  const containerSnapshot = { nodes, ready: true };
  const containerStore = {
    getSnapshot: () => containerSnapshot,
    refresh: async () => undefined,
    subscribe: () => () => undefined,
  };
  const contactsSnapshot = { entries: [], ready: true };
  const documentQueries: Partial<ContainerDocumentQueries> = {
    listLinkedContainerIdsByDocumentIds: async () => new Map(),
    loadDocumentSummary: async (localId) => documents.get(localId) ?? null,
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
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
    ).mockReturnValue({
      status: "pending",
    }),
  );
}

function ExplorerRouteProbe() {
  const explorerRoute = useMiniAppRouteSegments("explorer");
  return (
    <output data-testid="explorer-route">
      {explorerRoute.pathSegments.join("/")}
    </output>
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
    </div>
  );
}

function renderFavoritesHarness() {
  const miniApps = createMiniApps(() => null);
  return render(
    <WindowStateProvider>
      <AppNavigationProvider launcher={{ apps: miniApps }} mode="routed">
        <MiniAppBusProvider>
          <FavoritesStorageProvider scopeId="favorites-test">
            <WithWindowToolbar>
              <AddFavoritesButtons />
              <ExplorerRouteProbe />
              <Favorites />
            </WithWindowToolbar>
          </FavoritesStorageProvider>
        </MiniAppBusProvider>
      </AppNavigationProvider>
    </WindowStateProvider>,
  );
}

test("defaults to compact rows, cycles the three-way view switcher, resolves pinned items, opens in Explorer, and removes favorites", async () => {
  setupFavoritesRuntimeMocks({
    documents: new Map([[BUDGET_SUMMARY.id, BUDGET_SUMMARY]]),
    nodes: [ROOT_NODE, WORK_NODE],
  });

  const view = renderFavoritesHarness();

  expect(view.getByText(FAVORITES_LABELS.emptyList)).toBeTruthy();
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

  // Clicking the folder opens it in Explorer.
  fireEvent.click(view.getByRole("button", { name: "Work" }));
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "items/work-folder",
    );
  });

  // Clicking the document opens it in Explorer inside its container.
  fireEvent.click(view.getByRole("button", { name: "Q4 Budget" }));
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(
      "containers/work-folder/documents/doc-budget",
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
