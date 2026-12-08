import {
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import { useMemo } from "react";
import { useAppFeatureFlags } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalStoreSnapshot } from "../../../providers/sdk/useTearleadsSubscription";
import { findCurrentSelfContactLocalId } from "../../../stores/contacts/contactLabels";
import { useContactsStoreForContainer } from "../../../stores/contacts/useContactsStoreForContainer";
import { useCurrentSelfContactIdentity } from "../../../stores/contacts/useCurrentSelfContactIdentity";
import { useExplorerSystemProvisioning } from "../../../stores/explorer/useExplorerSystemProvisioning";

export function useFavoritesContainerContext(appData: RuntimeSnapshot) {
  const tearleads = useTearleads();
  const { isEnabled } = useAppFeatureFlags();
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
  const { contactsSystemSlot, visibleSystemSlots } =
    useExplorerSystemProvisioning({
      isPersonalOrganization,
      logError: appData.util.logError,
      nodes: containerSnapshot.nodes,
      organizationId: appData.auth.organizationId,
      rootContainerId: appData.state.containerId,
      showBuiltInSystemContainers: isEnabled("built-in-system-containers"),
    });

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
  const visibleContainerIdsKey = useMemo(
    () => Array.from(nodesById.keys()).sort().join("\u0000"),
    [nodesById],
  );
  const visibleContainerIds = useMemo(
    () =>
      new Set(
        visibleContainerIdsKey.length > 0
          ? visibleContainerIdsKey.split("\u0000")
          : [],
      ),
    [visibleContainerIdsKey],
  );
  const contactsContainerId = getExplorerSystemContainerId(
    visibleNodes,
    contactsSystemSlot,
    appData.auth.organizationId,
    appData.state.containerId,
  );
  const contactsStore = useContactsStoreForContainer(contactsContainerId);
  const contactsSnapshot = useTearleadsExternalStoreSnapshot(contactsStore);
  const selfContactIdentity = useCurrentSelfContactIdentity();
  const currentSelfContactLocalId = useMemo(
    () =>
      findCurrentSelfContactLocalId(
        contactsSnapshot.entries,
        selfContactIdentity,
      ),
    [contactsSnapshot.entries, selfContactIdentity],
  );

  return {
    containerStore,
    containersReady: containerSnapshot.ready,
    currentSelfContactLocalId,
    nodesById,
    visibleContainerIds,
  };
}
