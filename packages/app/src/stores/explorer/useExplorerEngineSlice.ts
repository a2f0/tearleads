import {
  type ContainerDocumentObjectSyncState,
  type ContainerNode,
  createContainerDocumentObjectSyncState,
  type EngineSliceParamsMap,
  type EngineSliceStateMap,
  type EngineSliceView,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import type {
  EngineProjectionContainerNode,
  EngineWasmContainerSyncState,
} from "@tearleads/core/engine-wasm";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { parseEngineAccessLevel } from "../../providers/engine/engineDocumentQueryMappers";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

function mapEngineContainerSyncState(
  syncState: EngineWasmContainerSyncState | undefined,
  fallback?: ContainerDocumentObjectSyncState | undefined,
): ContainerDocumentObjectSyncState {
  if (syncState === undefined) {
    return fallback ?? syncedContainerDocumentObjectSyncState;
  }
  switch (syncState) {
    case "synced":
      return syncedContainerDocumentObjectSyncState;
    case "local-only":
      return createContainerDocumentObjectSyncState({ localOnly: true });
    case "pending":
      return createContainerDocumentObjectSyncState({ hasPendingIntent: true });
    case "blocked":
      return createContainerDocumentObjectSyncState({ blocked: true });
  }
}

export function mapEngineProjectionContainerToNode(
  container: EngineProjectionContainerNode,
  fallback?: ContainerNode | undefined,
): ContainerNode {
  return {
    createdAt: fallback?.createdAt ?? null,
    effectiveAccessLevel: parseEngineAccessLevel(
      container.effectiveAccessLevel,
    ),
    icon: container.icon ?? null,
    id: container.id,
    kind: "container",
    metadataDocumentId: container.metadataDocumentId ?? null,
    metadataReady: container.metadataReady,
    name: container.name ?? "",
    organizationId: container.organizationId,
    parentId: container.parentId,
    primaryDocumentId: container.primaryDocumentId ?? null,
    rootLaneMember: container.rootLaneMember,
    syncState: fallback?.syncState ?? syncedContainerDocumentObjectSyncState,
    systemSlot:
      container.systemSlot !== null &&
      isContainerSystemSlot(container.systemSlot)
        ? container.systemSlot
        : null,
    updatedAt: fallback?.updatedAt ?? null,
  };
}

/**
 * Projects Rust `"explorer"` slice container summaries into the `ContainerNode`
 * representation expected by Explorer presentation and provisioning helpers.
 */
export function mapEngineContainersToExplorerNodes(
  containers: EngineSliceStateMap["explorer"]["containers"],
  options?: {
    readonly legacyNodesById?: ReadonlyMap<string, ContainerNode> | undefined;
  },
): ReadonlyArray<ContainerNode> {
  const legacyNodesById = options?.legacyNodesById;
  return containers.map((summary) => {
    const legacy = legacyNodesById?.get(summary.id);
    return {
      createdAt: summary.localCreatedAt ?? null,
      effectiveAccessLevel: parseEngineAccessLevel(
        summary.effectiveAccessLevel,
      ),
      icon: summary.icon ?? null,
      id: summary.id,
      kind: "container",
      metadataDocumentId: summary.metadataDocumentId ?? null,
      metadataReady: summary.displayName !== null,
      name: summary.displayName ?? "",
      organizationId: summary.organizationId,
      parentId: summary.parentId,
      primaryDocumentId:
        summary.primaryDocumentId !== undefined
          ? summary.primaryDocumentId
          : (legacy?.primaryDocumentId ?? null),
      rootLaneMember: summary.rootLaneMember,
      syncState: mapEngineContainerSyncState(
        summary.syncState,
        legacy?.syncState,
      ),
      systemSlot:
        summary.systemSlot !== null && isContainerSystemSlot(summary.systemSlot)
          ? summary.systemSlot
          : null,
      updatedAt: summary.localUpdatedAt,
    };
  });
}

/**
 * Subscribes to the live SQLite-backed Rust `"explorer"` ViewModel slice when
 * `EngineProvider` has an identity-matched open `EngineClient`, or returns
 * `null` in legacy mode.
 */
export function useExplorerEngineSlice(
  params?: EngineSliceParamsMap["explorer"],
): EngineSliceView<"explorer"> | null {
  return useOptionalEngineSlice("explorer", params);
}
