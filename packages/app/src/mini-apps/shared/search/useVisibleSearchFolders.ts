import { getVisibleExplorerNodes } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  CONTACTS_CONTAINER_NAME,
  isTrashSystemContainerNode,
} from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useMemo } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { useExplorerSystemProvisioning } from "../../../stores/explorer/useExplorerSystemProvisioning";
import { buildSortedContainerSelectOptions } from "../containers/containerTreeModel";

// System containers from outside the current organization that a search still
// reaches into, by name.
const VISIBLE_FOREIGN_SYSTEM_CONTAINER_NAMES: ReadonlyArray<string> = [
  CONTACTS_CONTAINER_NAME,
];

function collectTrashContainerIds(
  nodes: ReadonlyArray<ContainerNode>,
  currentOrganizationId: string | null | undefined,
  trashSystemSlot: ContainerSystemSlot | null,
): string[] {
  const ids: string[] = [];
  for (const node of nodes) {
    if (
      isTrashSystemContainerNode(node, {
        currentOrganizationId,
        trashSystemSlot,
      })
    ) {
      ids.push(node.id);
    }
  }
  return ids;
}

/**
 * The folders a document search can see and the visibility rules it must pass
 * to the index: the visible container tree, the Trash containers to exclude,
 * and the system slots this identity shows. A host that lists system
 * containers of its own, such as Explorer's built-in ones, passes the slots it
 * shows, or a search inside one of them finds nothing.
 */
export function useVisibleSearchFolders(
  options: {
    readonly visibleSystemSlots?: ReadonlySet<ContainerSystemSlot> | undefined;
  } = {},
) {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const scopeKey = appData.state.domainScope;
  const containerStore = useMemo(
    () => tearleads.deviceFirst.open().containerStore,
    [scopeKey, tearleads],
  );
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);
  const isPersonalOrganization = appData.auth.isAuthenticated
    ? appData.auth.organizationId !== null &&
      appData.auth.organizationId === appData.auth.defaultOrganizationId
    : true;
  const provisioning = useExplorerSystemProvisioning({
    isPersonalOrganization,
    logError: appData.util.logError,
    nodes: containerSnapshot.nodes,
    organizationId: appData.auth.organizationId,
    rootContainerId: appData.state.containerId,
    showBuiltInSystemContainers: false,
  });
  const { trashSystemSlot } = provisioning;
  const visibleSystemSlots =
    options.visibleSystemSlots ?? provisioning.visibleSystemSlots;

  const visibleNodes = useMemo(
    () =>
      getVisibleExplorerNodes(
        containerSnapshot.nodes,
        visibleSystemSlots,
        appData.auth.organizationId,
      ),
    [appData.auth.organizationId, containerSnapshot.nodes, visibleSystemSlots],
  );
  const nodesById = useMemo(
    () => new Map(visibleNodes.map((node) => [node.id, node])),
    [visibleNodes],
  );
  const folderOptions = useMemo(
    () => buildSortedContainerSelectOptions(visibleNodes, nodesById),
    [nodesById, visibleNodes],
  );
  const trashContainerIds = useMemo(
    () =>
      collectTrashContainerIds(
        containerSnapshot.nodes,
        appData.auth.organizationId,
        trashSystemSlot,
      ),
    [appData.auth.organizationId, containerSnapshot.nodes, trashSystemSlot],
  );
  const visibleSystemSlotList = useMemo(
    () => Array.from(visibleSystemSlots).sort(),
    [visibleSystemSlots],
  );

  return {
    containersReady: containerSnapshot.ready,
    currentOrganizationId: appData.auth.organizationId,
    domainScope: scopeKey,
    folderOptions,
    nodesById,
    trashContainerIds,
    visibleForeignSystemContainerNames: VISIBLE_FOREIGN_SYSTEM_CONTAINER_NAMES,
    visibleSystemSlotList,
  };
}
