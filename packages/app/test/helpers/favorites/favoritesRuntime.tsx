import { spyOn } from "bun:test";
import {
  type ContainerDocumentQueries,
  type ContainerNode,
  createDomainScope,
  type DocumentSummary,
  type EngineClient,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import {
  useWindowRefreshMenuItemValue,
  WindowStateProvider,
} from "@tearleads/windowing";
import type { ReactNode } from "react";
import { Favorites } from "../../../src/mini-apps/favorites/Favorites";
import { MiniAppBusProvider } from "../../../src/mini-apps/shared/bus/bus";
import * as DatabaseProvider from "../../../src/providers/db/DatabaseProvider";
import * as UseIdentityEngineClient from "../../../src/providers/engine/useIdentityEngineClient";
import * as TearleadsProvider from "../../../src/providers/sdk/TearleadsProvider";
import * as SystemBootstrapProvider from "../../../src/providers/system-bootstrap/SystemBootstrapProvider";
import * as UserSystemContainersProvider from "../../../src/providers/system-bootstrap/UserSystemContainersProvider";
import * as ContactsStoreHook from "../../../src/stores/contacts/useContactsStoreForContainer";
import * as SelfContactIdentityHook from "../../../src/stores/contacts/useCurrentSelfContactIdentity";
import * as DeviceFirstProvider from "../../../src/stores/device-first/DeviceFirstProvider";
import { FavoritesStorageProvider } from "../../../src/stores/favorites/FavoritesProvider";
import { AppNavigationTestProvider } from "../appNavigationTestProvider";
import { createMiniApps } from "../miniAppBusFixtures";
import type { RestoreList } from "../undoAfterEach";
import { WithWindowToolbar } from "../windowToolbarProbe";

export function favoriteFolder(
  id: string,
  name: string,
  overrides: Partial<ContainerNode> = {},
): ContainerNode {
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
    ...overrides,
  };
}

/** The folder that holds {@link BUDGET_SUMMARY}. */
export const WORK_FOLDER_ID = "work-folder";

export const BUDGET_SUMMARY: DocumentSummary = {
  containerId: WORK_FOLDER_ID,
  createdAt: "2026-01-05T00:00:00.000Z",
  documentId: "remote-budget",
  documentKind: "note",
  id: "doc-budget",
  title: "Q4 Budget",
  updatedAt: "2026-02-10T00:00:00.000Z",
};

interface FavoritesRuntimeOptions {
  /** Whether the folders have loaded; they have unless this is false. */
  readonly containersReady?: boolean;
  readonly documents?: ReadonlyArray<DocumentSummary>;
  /** The engine that reports favorites; without one the store is read. */
  readonly engineClient?: EngineClient;
  readonly loadDocumentError?: Error;
  readonly nodes: ReadonlyArray<ContainerNode>;
  readonly orphaned?: ReadonlyArray<DocumentSummary>;
  readonly refreshContainers?: () => Promise<void>;
}

/** What Favorites reads documents with, and how often it read one. */
function documentReads({
  documents = [],
  loadDocumentError,
  orphaned = [],
}: FavoritesRuntimeOptions) {
  let loads = 0;
  const queries: Partial<ContainerDocumentQueries> = {
    listLinkedContainerIdsByDocumentIds: async () => new Map(),
    loadContainerDocumentSummary: async ({ containerId, documentId }) =>
      documents.find(
        (summary) =>
          summary.documentId === documentId &&
          summary.containerId === containerId,
      ) ?? null,
    loadDocumentSummary: async (localId) => {
      loads += 1;
      if (loadDocumentError) throw loadDocumentError;
      return documents.find((summary) => summary.id === localId) ?? null;
    },
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
    loadOrphanedDocumentSummary: async ({ localId }) =>
      orphaned.find((summary) => summary.id === localId) ?? null,
  };
  return { loads: () => loads, queries };
}

const signedInAs = (signingFingerprint: string) => ({
  auth: {
    authToken: "token",
    isAuthenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  },
  crypto: { signingFingerprint },
  infra: { blobStore: null, dbId: "db-1", dbStatus: "ready" },
  state: {
    containerId: "root-folder",
    documentContainerId: "root-folder",
    domainScope: createDomainScope(),
    online: true,
  },
  util: { logError: () => undefined },
});

/** A workspace that is set up, with no system folders and no contacts. */
function mockReadyWorkspace(restores: RestoreList) {
  const contacts = { entries: [], ready: true };
  restores.push(
    spyOn(SystemBootstrapProvider, "useSystemBootstrap").mockReturnValue({
      isBootstrapping: false,
    } as ReturnType<typeof SystemBootstrapProvider.useSystemBootstrap>),
    spyOn(DatabaseProvider, "useDatabase").mockReturnValue({
      clearWorker: () => undefined,
      engineWait: null,
      status: "ready",
    } as unknown as ReturnType<typeof DatabaseProvider.useDatabase>),
    spyOn(
      UserSystemContainersProvider,
      "useUserSystemContainers",
    ).mockReturnValue([]),
    spyOn(ContactsStoreHook, "useContactsStoreForContainer").mockReturnValue({
      getSnapshot: () => contacts,
      subscribe: () => () => undefined,
    } as unknown as ReturnType<
      typeof ContactsStoreHook.useContactsStoreForContainer
    >),
    spyOn(
      SelfContactIdentityHook,
      "useCurrentSelfContactIdentity",
    ).mockReturnValue({ status: "pending" }),
  );
}

/** Stands in for everything that Favorites reads, signed in as Alice. */
export function mockFavoritesRuntime(
  restores: RestoreList,
  options: FavoritesRuntimeOptions,
) {
  const reads = documentReads(options);
  const listeners = new Set<() => void>();
  let containers = {
    nodes: options.nodes,
    ready: options.containersReady ?? true,
  };
  const openStore = (refresh = () => Promise.resolve()) => ({
    getSnapshot: () => containers,
    refresh,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  let containerStore = openStore(options.refreshContainers);
  let runtime = signedInAs("fp-alice");

  mockReadyWorkspace(restores);
  restores.push(
    spyOn(TearleadsProvider, "useTearleads").mockReturnValue({
      containerContents: { documentQueries: () => reads.queries },
      deviceFirst: { open: () => ({ containerStore }) },
    } as unknown as ReturnType<typeof TearleadsProvider.useTearleads>),
    spyOn(TearleadsProvider, "useTearleadsRuntime").mockImplementation(
      () => runtime as unknown as TearleadsProvider.RuntimeSnapshot,
    ),
  );
  if (options.engineClient) {
    restores.push(
      spyOn(UseIdentityEngineClient, "useIdentityEngineClient").mockReturnValue(
        options.engineClient,
      ),
      // An engine brings its own folder store, which reads a real database.
      spyOn(
        DeviceFirstProvider,
        "useOptionalDeviceFirstContainerContents",
      ).mockImplementation(
        () =>
          ({
            containerStore,
            documentQueries: reads.queries,
          }) as unknown as ReturnType<
            typeof DeviceFirstProvider.useOptionalDeviceFirstContainerContents
          >,
      ),
    );
  }

  return {
    /** How often a document was read. */
    documentLoads: reads.loads,
    /** The folders finish loading. */
    setContainersReady: (nodes: ReadonlyArray<ContainerNode>) => {
      containers = { nodes, ready: true };
      for (const listener of listeners) listener();
    },
    /** Another identity signs in, with a store of its own. */
    signInAs: (signingFingerprint: string) => {
      containerStore = openStore();
      runtime = signedInAs(signingFingerprint);
    },
  };
}

/** Shows the window's Refresh item, which says whether it is running. */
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

/** Favorites in a window of a phone, beside what the test adds to it. */
export function FavoritesWindow({
  children,
  scopeId = "fp-alice",
}: {
  readonly children?: ReactNode;
  readonly scopeId?: string;
}) {
  return (
    <WindowStateProvider>
      <AppNavigationTestProvider
        launcher={{ apps: createMiniApps(() => null) }}
        mode="routed"
      >
        <MiniAppBusProvider>
          <FavoritesStorageProvider scopeId={scopeId}>
            <WithWindowToolbar>
              {children}
              <RefreshProbe />
              <Favorites />
            </WithWindowToolbar>
          </FavoritesStorageProvider>
        </MiniAppBusProvider>
      </AppNavigationTestProvider>
    </WindowStateProvider>
  );
}
