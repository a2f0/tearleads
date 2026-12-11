import {
  canResolveExplorerTrashContainer,
  findExplorerSystemNode,
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type { BuiltInSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsContextValue,
  ContainerContentsStore,
  ContainerNode,
  EngineSliceParamsMap,
  EngineSliceView,
  LocalProjectionView,
  ReconciliationService,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  createContext,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
} from "react";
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
): () => Promise<ContainerNode | null> {
  const {
    currentOrganizationId,
    currentRootContainerId,
    engineSlice,
    logError,
    store,
    trashSystemSlot,
  } = context;

  return useCallback(async () => {
    if (!trashSystemSlot) {
      return null;
    }

    const currentSnapshot = store.getSnapshot();
    const currentNodes =
      engineSlice?.status === "ready"
        ? mapEngineContainersToExplorerNodes(engineSlice.state.containers, {
            readOnly: !currentSnapshot.ready,
          })
        : currentSnapshot.nodes;
    const currentTrashNode = findExplorerSystemNode(
      currentNodes,
      trashSystemSlot,
      currentOrganizationId,
      currentRootContainerId,
    );
    if (currentTrashNode) {
      return currentTrashNode;
    }

    // Mutations still go through the legacy ContainerContentsStore; fail closed
    // when overlaying a live Rust slice over an unready legacy store.
    if (engineSlice !== null && !currentSnapshot.ready) {
      return null;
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
    engineSlice,
    logError,
    store,
    trashSystemSlot,
  ]);
}

function useEngineProjectedExplorerNodes(
  engineSlice: EngineSliceView<"explorer"> | null,
  legacyNodes: ReadonlyArray<ContainerNode>,
  legacyReady: boolean,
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
            readOnly: !legacyReady,
          })
        : null,
    [engineSlice, legacyNodesById, legacyReady],
  );
}

export function ExplorerProvider({
  children,
  showBuiltInSystemContainers = false,
}: PropsWithChildren<{ showBuiltInSystemContainers?: boolean }>) {
  const tearleads = useTearleads();
  const {
    containerStore: store,
    reconciler,
    runtime,
    view,
  } = useDeviceFirstContainerContents();
  const storeSnapshot = useTearleadsExternalStoreSnapshot(store);
  const explorerSliceParams = useMemo<EngineSliceParamsMap["explorer"]>(
    () => ({
      ...(runtime.auth.organizationId
        ? { organizationId: runtime.auth.organizationId }
        : {}),
      ...(runtime.state.containerId
        ? { containerId: runtime.state.containerId }
        : {}),
    }),
    [runtime.auth.organizationId, runtime.state.containerId],
  );
  const engineSlice = useExplorerEngineSlice(explorerSliceParams);
  const engineNodes = useEngineProjectedExplorerNodes(
    engineSlice,
    storeSnapshot.nodes,
    storeSnapshot.ready,
  );
  const activeNodes = engineNodes ?? storeSnapshot.nodes;
  const isPersonalOrganization = runtime.auth.isAuthenticated
    ? runtime.auth.organizationId !== null &&
      runtime.auth.organizationId === runtime.auth.defaultOrganizationId
    : true;
  const {
    builtInSystemContainers,
    contactsSystemSlot,
    trashSystemSlot,
    visibleSystemSlots,
  } = useExplorerSystemProvisioning({
    isPersonalOrganization,
    nodes: activeNodes,
    organizationId: runtime.auth.organizationId,
    rootContainerId: runtime.state.containerId,
    showBuiltInSystemContainers,
    logError: tearleads.logError,
  });
  const contextValue = useMemo(
    () => ({
      builtInSystemContainers,
      contactsSystemSlot,
      currentOrganizationId: runtime.auth.organizationId,
      currentRootContainerId: runtime.state.containerId,
      engineSlice,
      logError: tearleads.logError,
      reconciler,
      store,
      trashSystemSlot,
      view,
      visibleSystemSlots,
    }),
    [
      builtInSystemContainers,
      contactsSystemSlot,
      engineSlice,
      reconciler,
      runtime.auth.organizationId,
      runtime.state.containerId,
      store,
      tearleads.logError,
      trashSystemSlot,
      view,
      visibleSystemSlots,
    ],
  );

  return (
    <ExplorerContext.Provider value={contextValue}>
      {children}
    </ExplorerContext.Provider>
  );
}

export function useExplorer(): ExplorerContextValue {
  const context = useContext(ExplorerContext);
  if (!context) {
    throw new Error("useExplorer must be used within an ExplorerProvider.");
  }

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
  const snapshot = useTearleadsExternalStoreSnapshot(store);
  const ensureTrashContainer = useEnsureExplorerTrashContainer(context);
  const engineNodes = useEngineProjectedExplorerNodes(
    engineSlice,
    snapshot.nodes,
    snapshot.ready,
  );
  const sourceNodes = engineNodes ?? snapshot.nodes;
  const ready = engineNodes !== null ? true : snapshot.ready;

  return useMemo(
    () => ({
      // deleteContainer is part of the SDK store context contract
      // (ContainerContentsContextValue), so the context value must carry it. The
      // explorer UI no longer wires it to any menu action — folders are removed
      // by moving them to Trash and purging from there — so the narrower
      // ExplorerModelExplorer omits it.
      ...projectFacade(store, explorerContextStoreKeys),
      ...snapshot,
      builtInSystemContainers,
      // Trash creation still writes through the legacy ContainerContentsStore;
      // gate resolution on legacy store readiness when overlaying a Rust slice
      // so rust-engine read-only mode never offers a broken write path.
      canResolveTrashContainer:
        (engineSlice === null || snapshot.ready) &&
        canResolveExplorerTrashContainer(trashSystemSlot),
      contactsSystemSlot,
      engineSlice,
      ensureTrashContainer,
      reconciler,
      ready,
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
      trashContainerId: getExplorerSystemContainerId(
        sourceNodes,
        trashSystemSlot,
        currentOrganizationId,
        currentRootContainerId,
      ),
      trashSystemSlot,
      view,
      visibleSystemSlots,
    }),
    [
      builtInSystemContainers,
      engineSlice,
      ensureTrashContainer,
      ready,
      reconciler,
      snapshot,
      sourceNodes,
      store,
      contactsSystemSlot,
      currentOrganizationId,
      currentRootContainerId,
      trashSystemSlot,
      view,
      visibleSystemSlots,
    ],
  );
}
