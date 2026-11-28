import type { ContainerNode } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useMemo } from "react";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { getVisibleExplorerNodes } from "../../../stores/explorer/ExplorerSystemContainers";
import { useExplorerSystemProvisioning } from "../../../stores/explorer/useExplorerSystemProvisioning";
import {
  EXPLORER_TRASH_CONTAINER_ICON,
  isTrashSystemContainerNode,
} from "../../../stores/systemContainers";
import { buildSortedContainerSelectOptions } from "../../shared/containers/containerTreeModel";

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
      }) ||
      (node.systemSlot !== null &&
        node.icon?.trim() === EXPLORER_TRASH_CONTAINER_ICON)
    ) {
      ids.push(node.id);
    }
  }
  return ids;
}

export function useVisibleSearchFolders() {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const scopeKey = appData.state.domainScope;
  const containerStore = useMemo(
    () => tearleads.deviceFirst.open().containerStore,
    [scopeKey, tearleads],
  );
  const containerSnapshot = useTearleadsExternalStoreSnapshot(containerStore);
  const { trashSystemSlot, visibleSystemSlots } = useExplorerSystemProvisioning(
    {
      logError: appData.util.logError,
      organizationId: appData.auth.organizationId,
      showBuiltInSystemContainers: false,
    },
  );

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
    visibleSystemSlotList,
  };
}
