import {
  canResolveExplorerTrashContainer,
  findExplorerSystemNode,
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { BuiltInSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsContextValue,
  ContainerContentsSnapshot,
  ContainerContentsStore,
  ContainerNode,
  EngineSliceParamsMap,
  EngineSliceView,
  LocalProjectionView,
  ReconciliationService,
} from "@tearleads/client-sdk";
import {
  getOrCreateEngineContainerContentsStore,
  isEngineContainerContentsStoreForClient,
  updateEngineContainerStoreApiBaseUrl,
} from "@tearleads/client-sdk/engine-workflows";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
} from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  defineFacadeKeys,
  projectFacade,
} from "../../providers/sdk/projectFacade";
import { useTearleads } from "../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";
import { useDeviceFirstContainerContents } from "../device-first/DeviceFirstProvider";
import { ensureTrashSystemContainer } from "../systemContainerTrash";
import {
  mapEngineContainersToExplorerNodes,
  useExplorerEngineSlice,
} from "./useExplorerEngineSlice";
import { useExplorerSystemProvisioning } from "./useExplorerSystemProvisioning";

export {
  canProvisionExplorerSystemContainers,
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";

interface ExplorerContextModel {
  builtInSystemContainers: ReadonlyArray<BuiltInSystemContainer>;
  contactsSystemSlot: ContainerSystemSlot | null;
  currentOrganizationId: string | null;
  currentRootContainerId: string | null;
  engineSlice?: EngineSliceView<"explorer"> | null | undefined;
  fallbackNodes?: ReadonlyArray<ContainerNode> | undefined;
  logError: (message: string | Error, cause?: unknown) => void;
  reconciler: ReconciliationService;
  store: ContainerContentsStore;
  trashSystemSlot: ContainerSystemSlot | null;
  view: LocalProjectionView;
  visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
}

interface ExplorerContextValue extends ContainerContentsContextValue {
  /** Known identities preserve routes while their display metadata hydrates. */
  knownNodes: ReadonlyArray<ContainerNode>;
  builtInSystemContainers: ReadonlyArray<BuiltInSystemContainer>;
  canResolveTrashContainer: boolean;
  contactsSystemSlot: ContainerSystemSlot | null;
  /**
   * Live SQLite-backed Rust `"explorer"` ViewModel slice when `EngineProvider`
   * has an open `EngineClient`, or `null` when running in legacy mode.
   */
  engineSlice: EngineSliceView<"explorer"> | null;
  ensureTrashContainer: () => Promise<ContainerNode | null>;
  reconciler: ReconciliationService;
  trashContainerId: string | null;
  trashSystemSlot: ContainerSystemSlot | null;
  view: LocalProjectionView;
  visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
}

export const ExplorerContext = createContext<ExplorerContextModel | null>(null);

type ExplorerContextStoreFacade = Pick<
  ContainerContentsStore,
  Extract<keyof ContainerContentsStore, keyof ContainerContentsContextValue>
>;

const explorerContextStoreKeys = defineFacadeKeys<ExplorerContextStoreFacade>()(
  [
    "cancelContainerMove",
    "createChild",
    "deleteContainer",
    "discardBlockedContainerCreate",
    "emptyTrash",
    "ensureSystemContainer",
    "moveContainer",
    "purgeContainer",
    "refresh",
    "refreshRootLane",
    "renameContainer",
    "requestSync",
    "setContainerIcon",
    "setContainerPrimaryDocument",
    "shareWithGroup",
    "shareWithUser",
  ],
);

function useEnsureExplorerTrashContainer(
  context: ExplorerContextModel,
  nodes: ReadonlyArray<ContainerNode>,
  ready: boolean,
): () => Promise<ContainerNode | null> {
  const {
    currentOrganizationId,
    currentRootContainerId,
    logError,
    store,
    trashSystemSlot,
  } = context;

  return useCallback(async () => {
    if (!trashSystemSlot) {
      return null;
    }

    const currentSnapshot = store.getSnapshot();
    if (!ready && !currentSnapshot.ready) {
      return null;
    }

    const candidateNodes = currentSnapshot.ready
      ? currentSnapshot.nodes
      : nodes;
    const currentTrashNode = findExplorerSystemNode(
      candidateNodes,
      trashSystemSlot,
      currentOrganizationId,
      currentRootContainerId,
    );
    if (currentTrashNode) {
      return currentTrashNode;
    }

    try {
      return await ensureTrashSystemContainer(store, trashSystemSlot);
    } catch (error) {
      logError("Failed to ensure explorer trash container", error);
      return null;
    }
  }, [
    currentOrganizationId,
    currentRootContainerId,
    logError,
    nodes,
    ready,
    store,
    trashSystemSlot,
  ]);
}

function useEngineProjectedExplorerNodes(
  engineSlice: EngineSliceView<"explorer"> | null,
  legacyNodes: ReadonlyArray<ContainerNode>,
): ReadonlyArray<ContainerNode> | null {
  const legacyNodesById = useMemo(
    () => new Map(legacyNodes.map((node) => [node.id, node])),
    [legacyNodes],
  );
  return useMemo(
    () =>
      engineSlice?.status === "ready"
        ? mapEngineContainersToExplorerNodes(engineSlice.state.containers, {
            legacyNodesById,
          })
        : null,
    [engineSlice, legacyNodesById],
  );
}

function useExplorerStoreAndSlice() {
  const engineClient = useIdentityEngineClient();
  const deviceFirst = useDeviceFirstContainerContents();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const store = useMemo(() => {
    if (!engineClient) return deviceFirst.containerStore;
    return isEngineContainerContentsStoreForClient(
      deviceFirst.containerStore,
      engineClient,
    )
      ? deviceFirst.containerStore
      : getOrCreateEngineContainerContentsStore(
          engineClient,
          deviceFirst.runtime,
          apiBaseUrl,
        );
  }, [
    apiBaseUrl,
    deviceFirst.containerStore,
    deviceFirst.runtime,
    engineClient,
  ]);
  useLayoutEffect(() => {
    if (engineClient) {
      updateEngineContainerStoreApiBaseUrl(engineClient, apiBaseUrl);
    }
    if (store !== deviceFirst.containerStore) {
      store.updateRuntime(deviceFirst.runtime);
    }
  }, [
    apiBaseUrl,
    deviceFirst.containerStore,
    deviceFirst.runtime,
    engineClient,
    store,
  ]);
  const legacySnapshot = useTearleadsExternalStoreSnapshot(
    deviceFirst.containerStore,
  );
  const storeSnapshot = useTearleadsExternalStoreSnapshot(store);
  const { containerId } = deviceFirst.runtime.state;
  // Explorer shows containers across all accessible organizations (including
  // foreign-organization containers shared directly or through a group), so
  // the slice subscription must not filter by the caller's active org.
  const explorerSliceParams = useMemo<EngineSliceParamsMap["explorer"]>(
    () => (containerId ? { containerId } : {}),
    [containerId],
  );
  const engineSlice = useExplorerEngineSlice(explorerSliceParams);
  const engineNodes = useEngineProjectedExplorerNodes(
    engineSlice,
    legacySnapshot.nodes,
  );
  return {
    activeNodes: engineNodes ?? storeSnapshot.nodes,
    deviceFirst,
    engineSlice,
    fallbackNodes: legacySnapshot.nodes,
    store,
  };
}

export function ExplorerProvider({
  children,
  showBuiltInSystemContainers = false,
}: PropsWithChildren<{ showBuiltInSystemContainers?: boolean }>) {
  const tearleads = useTearleads();
  const { activeNodes, deviceFirst, engineSlice, fallbackNodes, store } =
    useExplorerStoreAndSlice();
  const { reconciler, runtime, view } = deviceFirst;
  // System folders are made under this root, so they are looked up there too.
  const rootContainerId = runtime.state.documentContainerId ?? null;
  const isPersonalOrganization = runtime.auth.isAuthenticated
    ? runtime.auth.organizationId !== null &&
      runtime.auth.organizationId === runtime.auth.defaultOrganizationId
    : true;
  const provisioning = useExplorerSystemProvisioning({
    isPersonalOrganization,
    nodes: activeNodes,
    organizationId: runtime.auth.organizationId,
    rootContainerId,
    showBuiltInSystemContainers,
    logError: tearleads.logError,
  });
  const contextValue = useMemo(
    () => ({
      ...provisioning,
      currentOrganizationId: runtime.auth.organizationId,
      currentRootContainerId: rootContainerId,
      engineSlice,
      fallbackNodes,
      logError: tearleads.logError,
      reconciler,
      store,
      view,
    }),
    [
      engineSlice,
      fallbackNodes,
      provisioning,
      reconciler,
      rootContainerId,
      runtime.auth.organizationId,
      store,
      tearleads.logError,
      view,
    ],
  );

  return (
    <ExplorerContext.Provider value={contextValue}>
      {children}
    </ExplorerContext.Provider>
  );
}

function projectExplorerContextValue(
  context: ExplorerContextModel,
  snapshot: ContainerContentsSnapshot,
  sourceNodes: ReadonlyArray<ContainerNode>,
  ready: boolean,
  ensureTrashContainer: () => Promise<ContainerNode | null>,
): ExplorerContextValue {
  const {
    builtInSystemContainers,
    contactsSystemSlot,
    currentOrganizationId,
    currentRootContainerId,
    engineSlice = null,
    reconciler,
    store,
    trashSystemSlot,
    view,
    visibleSystemSlots,
  } = context;
  return {
    // deleteContainer is part of the SDK store context contract
    // (ContainerContentsContextValue), so the context value must carry it. The
    // explorer UI no longer wires it to any menu action — folders are removed
    // by moving them to Trash and purging from there — so the narrower
    // ExplorerModelExplorer omits it.
    ...projectFacade(store, explorerContextStoreKeys),
    ...snapshot,
    builtInSystemContainers,
    canResolveTrashContainer:
      ready && canResolveExplorerTrashContainer(trashSystemSlot),
    contactsSystemSlot,
    engineSlice,
    ensureTrashContainer,
    knownNodes: getVisibleExplorerNodes(
      sourceNodes,
      visibleSystemSlots,
      currentOrganizationId,
      true,
    ),
    nodes: getVisibleExplorerNodes(
      sourceNodes,
      visibleSystemSlots,
      currentOrganizationId,
    ),
    ready,
    reconciler,
    trashContainerId: getExplorerSystemContainerId(
      sourceNodes,
      trashSystemSlot,
      currentOrganizationId,
      currentRootContainerId,
    ),
    trashSystemSlot,
    view,
    visibleSystemSlots,
  };
}

export function useExplorer(): ExplorerContextValue {
  const context = useContext(ExplorerContext);
  if (!context) {
    throw new Error("useExplorer must be used within an ExplorerProvider.");
  }
  const snapshot = useTearleadsExternalStoreSnapshot(context.store);
  const engineNodes = useEngineProjectedExplorerNodes(
    context.engineSlice ?? null,
    context.fallbackNodes ?? snapshot.nodes,
  );
  const sourceNodes = engineNodes ?? snapshot.nodes;
  const ready = engineNodes !== null ? true : snapshot.ready;
  const ensureTrashContainer = useEnsureExplorerTrashContainer(
    context,
    sourceNodes,
    ready,
  );
  return useMemo(
    () =>
      projectExplorerContextValue(
        context,
        snapshot,
        sourceNodes,
        ready,
        ensureTrashContainer,
      ),
    [context, ensureTrashContainer, ready, snapshot, sourceNodes],
  );
}
