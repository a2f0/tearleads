import { loadVerifiedContainerCreateBundles } from "../../../../data/persistence/verifiedManifestBundlePersistence";
import type { ExecSql } from "../../../../data/sqlite/sqlSchema";
import { hasRemoteContainerMetadataState } from "../reconciliation";
import type { ContainerState } from "../types";
import {
  cachedDestinationRole,
  rememberDestinationRole,
} from "./destinationRoleCache";

function isFixedRoleContainer(containerState: ContainerState): boolean {
  const { container } = containerState;
  return (
    hasRemoteContainerMetadataState(containerState) &&
    Boolean(container.organizationId) &&
    (container.parentId === null || container.systemSlot !== null)
  );
}

/**
 * Re-populates the in-memory immutable destination-role cache on cold start
 * from locally stored, digest-checked epoch-1 `container.create` bundles so a
 * returning user's own root and system containers remain usable offline while
 * foreign-created shared roots stay refused.
 */
export async function hydrateCachedDestinationRolesFromVerifiedBundles(
  execSql: ExecSql,
  containerStates: ReadonlyArray<ContainerState>,
): Promise<void> {
  const uncachedFixed = containerStates.filter(
    (state) =>
      isFixedRoleContainer(state) &&
      cachedDestinationRole(execSql, state.container) === undefined,
  );
  if (uncachedFixed.length === 0) return;

  const queryIds = new Set<string>();
  for (const { container } of uncachedFixed) {
    queryIds.add(container.id);
    if (container.parentId) queryIds.add(container.parentId);
  }
  const verifiedCreates = await loadVerifiedContainerCreateBundles(execSql, [
    ...queryIds,
  ]);
  if (verifiedCreates.size === 0) return;

  for (const { container } of uncachedFixed) {
    const created = verifiedCreates.get(
      `${container.organizationId}:${container.id}`,
    );
    if (
      !created ||
      created.parentId !== container.parentId ||
      created.systemSlot !== (container.systemSlot ?? null)
    ) {
      continue;
    }
    if (created.parentId === null) {
      rememberDestinationRole(execSql, container, {
        createSignerUserId: created.createSignerUserId,
        metadataDocumentId: created.metadataDocumentId,
        parentId: null,
        rootContainerId: created.containerId,
        rootCreateManifestHash: created.manifestHash,
        rootCreateSignerUserId: created.createSignerUserId,
        rootMetadataDocumentId: created.metadataDocumentId,
        systemSlot: created.systemSlot,
      });
      continue;
    }
    const rootCreated = verifiedCreates.get(
      `${container.organizationId}:${created.parentId}`,
    );
    if (
      !rootCreated ||
      rootCreated.parentId !== null ||
      rootCreated.systemSlot !== null
    ) {
      continue;
    }
    rememberDestinationRole(execSql, container, {
      createSignerUserId: created.createSignerUserId,
      metadataDocumentId: created.metadataDocumentId,
      parentId: created.parentId,
      rootContainerId: rootCreated.containerId,
      rootCreateManifestHash: rootCreated.manifestHash,
      rootCreateSignerUserId: rootCreated.createSignerUserId,
      rootMetadataDocumentId: rootCreated.metadataDocumentId,
      systemSlot: created.systemSlot,
    });
  }
}
