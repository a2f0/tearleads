import { normalizeEffectiveAccessLevel } from "../../data/keying/accessLevel";
import type { ContainerRecord } from "../../workflows/container-contents/containerPersistence";
import { readContainerMetadataValue } from "../../workflows/container-contents/metadata/containerMetadataDocument";
import type { ContainerState } from "../../workflows/container-contents/remoteHydration";
import { createContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import type { ContainerNode } from "./types";

function hasContainerMetadata(containerState: ContainerState): boolean {
  const version = containerState.doc.oplogVersion();
  try {
    return version.length() > 0;
  } finally {
    version.free();
  }
}

/**
 * Whether this device holds the folder's metadata. False for a remote folder
 * that a listing discovered and whose metadata document has not been
 * downloaded yet: its name and icon are placeholders until then, not values
 * the folder holds, so nothing may be decided from them or written back.
 * Published as `ContainerNode.metadataReady`.
 */
export function isContainerMetadataReady(
  containerState: ContainerState,
): boolean {
  return (
    !containerState.record.documentId || hasContainerMetadata(containerState)
  );
}

function hasPendingContainerTimestamp(container: ContainerRecord): boolean {
  const localUpdatedAt = container.localUpdatedAt ?? null;
  const serverUpdatedAt = container.serverUpdatedAt ?? null;

  return (
    localUpdatedAt !== null &&
    (serverUpdatedAt === null ||
      localUpdatedAt.localeCompare(serverUpdatedAt) > 0)
  );
}

export function toContainerNode(containerState: ContainerState): ContainerNode {
  const { container, record } = containerState;
  const systemSlot = container.systemSlot ?? null;
  const node: ContainerNode = {
    effectiveAccessLevel: normalizeEffectiveAccessLevel(
      container.effectiveAccessLevel,
    ),
    id: container.id,
    kind: "container",
    metadataDocumentId: container.metadataDocumentId ?? record.documentId,
    metadataReady: isContainerMetadataReady(containerState),
    name: container.name,
    organizationId: container.organizationId,
    parentId: container.parentId,
    primaryDocumentId:
      readContainerMetadataValue(containerState.doc, container.name)
        .primaryDocumentId ?? null,
    syncState: createContainerDocumentObjectSyncState({
      localOnly:
        !container.serverCreatedAt ||
        !container.metadataDocumentId ||
        !record.documentId,
      pendingUpdateCount: hasPendingContainerTimestamp(container) ? 1 : 0,
    }),
  };

  if (container.rootLaneMember || container.parentId === null) {
    node.rootLaneMember = true;
  }

  if (systemSlot) {
    node.systemSlot = systemSlot;
  }

  if (container.icon) {
    node.icon = container.icon;
  }

  if (container.createdAt) {
    node.createdAt = container.createdAt;
  }
  if (container.updatedAt) {
    node.updatedAt = container.updatedAt;
  }

  return node;
}

export function isContainerInSubtree(
  containersById: ReadonlyMap<string, ContainerState>,
  containerId: string,
  rootContainerId: string,
): boolean {
  let currentContainerId: string | null = containerId;
  const visitedContainerIds = new Set<string>();

  while (currentContainerId !== null) {
    if (currentContainerId === rootContainerId) {
      return true;
    }

    if (visitedContainerIds.has(currentContainerId)) {
      return false;
    }
    visitedContainerIds.add(currentContainerId);

    const currentContainerState = containersById.get(currentContainerId);
    currentContainerId = currentContainerState?.container.parentId ?? null;
  }

  return false;
}

export function getSnapshotNodes(
  containersById: ReadonlyMap<string, ContainerState>,
): ReadonlyArray<ContainerNode> {
  return Array.from(containersById.values(), (containerState) =>
    toContainerNode(containerState),
  ).sort((left, right) =>
    left.name.localeCompare(right.name, undefined, {
      sensitivity: "base",
    }),
  );
}
