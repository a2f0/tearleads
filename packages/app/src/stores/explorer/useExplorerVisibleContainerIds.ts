import { getVisibleExplorerNodes } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import type {
  ContainerNode,
  EngineSliceParamsMap,
} from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import { useAppFeatureFlags } from "../../providers/feature-flags/AppFeatureFlagsProvider";
import {
  useOptionalTearleads,
  useOptionalTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import { useTearleadsExternalValue } from "../../providers/sdk/useTearleadsSubscription";
import { useDeviceFirstContextIfMounted } from "../device-first/DeviceFirstProvider";
import {
  mapEngineContainersToExplorerNodes,
  useExplorerEngineSlice,
} from "./useExplorerEngineSlice";
import { useOptionalExplorerSystemProvisioning } from "./useExplorerSystemProvisioning";

const EMPTY_NODES: ReadonlyArray<ContainerNode> = [];
const NOOP_UNSUBSCRIBE = () => undefined;
const NOOP_LOG_ERROR = () => undefined;

/**
 * The container IDs Explorer currently displays on this device, using the same
 * engine/store sources and system-slot visibility rules as `ExplorerProvider`.
 * Returns `null` when rendered outside both `DeviceFirstProvider` and an open
 * Rust engine (such as isolated unit tests without a local container store).
 */
export function useExplorerVisibleContainerIds(): ReadonlySet<string> | null {
  const deviceFirst = useDeviceFirstContextIfMounted();
  const tearleads = useOptionalTearleads();
  const optionalRuntime = useOptionalTearleadsRuntime();
  const { isEnabled } = useAppFeatureFlags();

  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      deviceFirst
        ? deviceFirst.containerStore.subscribe(onStoreChange)
        : NOOP_UNSUBSCRIBE,
    [deviceFirst],
  );
  const getSnapshot = useCallback(
    () => (deviceFirst ? deviceFirst.containerStore.getSnapshot() : null),
    [deviceFirst],
  );
  const storeSnapshot = useTearleadsExternalValue(subscribe, getSnapshot);
  const runtime = deviceFirst?.runtime ?? optionalRuntime;
  const containerId = runtime?.state.containerId;
  const explorerSliceParams = useMemo<EngineSliceParamsMap["explorer"]>(
    () => (containerId ? { containerId } : {}),
    [containerId],
  );
  const engineSlice = useExplorerEngineSlice(explorerSliceParams);
  const legacyNodes = storeSnapshot?.nodes ?? EMPTY_NODES;
  const legacyNodesById = useMemo(
    () => new Map(legacyNodes.map((node) => [node.id, node])),
    [legacyNodes],
  );
  const engineNodes = useMemo(
    () =>
      engineSlice?.status === "ready"
        ? mapEngineContainersToExplorerNodes(engineSlice.state.containers, {
            legacyNodesById,
          })
        : null,
    [engineSlice, legacyNodesById],
  );
  const sourceNodes =
    engineNodes ?? (storeSnapshot ? storeSnapshot.nodes : null);

  const auth = runtime?.auth;
  const currentOrganizationId = auth?.organizationId ?? null;
  const rootContainerId = runtime?.state.documentContainerId ?? null;
  const isPersonalOrganization = auth?.isAuthenticated
    ? currentOrganizationId !== null &&
      currentOrganizationId === auth.defaultOrganizationId
    : true;
  const { visibleSystemSlots } = useOptionalExplorerSystemProvisioning({
    isPersonalOrganization,
    logError: tearleads?.logError ?? NOOP_LOG_ERROR,
    nodes: sourceNodes ?? EMPTY_NODES,
    organizationId: currentOrganizationId,
    rootContainerId,
    showBuiltInSystemContainers: isEnabled("built-in-system-containers"),
  });

  return useMemo(() => {
    if (sourceNodes === null) {
      return null;
    }
    const visibleNodes = getVisibleExplorerNodes(
      sourceNodes,
      visibleSystemSlots,
      currentOrganizationId,
    );
    return new Set(visibleNodes.map((node) => node.id));
  }, [currentOrganizationId, sourceNodes, visibleSystemSlots]);
}
