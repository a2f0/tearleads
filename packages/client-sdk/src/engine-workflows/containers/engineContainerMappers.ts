import type {
  EngineProjectionContainerNode,
  EngineWasmContainerSummary,
  EngineWasmContainerSyncState,
} from "@tearleads/core/engine-wasm";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerNode } from "../../client";
import {
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "../../workflows/container-contents/syncState";
import { parseEngineAccessLevel } from "../documents/engineDocumentQueryMappers";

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
 * Whether only the unsigned listing calls this folder a reserved organization
 * root (`Organization Metadata` or `Roster Profiles`). The engine repeats that
 * claim as the role of a root until its signed head proves it.
 */
function isUnprovenReservedOrgRoot(
  summary: EngineWasmContainerSummary,
): boolean {
  return (
    summary.claimedSystemSlot !== undefined &&
    summary.systemSlot === summary.claimedSystemSlot
  );
}

/**
 * Projects Rust container-tree slice (`CONTAINER_TREE_ENGINE_SLICE_ID`) container
 * summaries into the `ContainerNode` representation expected by tree presentation
 * and provisioning helpers. A reserved organization root (`Organization Metadata`
 * or `Roster Profiles`) is left out until its signed head proves the role: nobody
 * may take it for the user's own root, and nothing may be written into it as the
 * organization's folder.
 */
export function mapEngineContainersToExplorerNodes(
  containers: ReadonlyArray<EngineWasmContainerSummary>,
  options?: {
    readonly legacyNodesById?: ReadonlyMap<string, ContainerNode> | undefined;
  },
): ReadonlyArray<ContainerNode> {
  const legacyNodesById = options?.legacyNodesById;
  const listed = containers.filter((item) => !isUnprovenReservedOrgRoot(item));
  return listed.map((summary) => {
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
