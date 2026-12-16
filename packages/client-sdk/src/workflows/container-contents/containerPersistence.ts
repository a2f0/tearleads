import {
  type ContainerContentsPersistence,
  sqlContainerContentsPersistence as defaultContainerContentsPersistence,
} from "../../data/persistence/container-contents/containerContentsPersistence";
import {
  type ContainerSyncWatermarkLane,
  containerContentsSyncLane,
  containerParentSyncLane,
} from "../../data/persistence/container-contents/containerSyncWatermarkPersistence";

export type {
  ContainerContentsPersistence,
  ContainerMetadataRecord as ContainerDocumentRecord,
} from "../../data/persistence/container-contents/containerContentsPersistence";
export type { ContainerRecord } from "../../data/persistence/container-contents/containerPersistence";
export {
  type ContainerSyncWatermarkLane,
  ContainerSyncWatermarkRepository,
} from "../../data/persistence/container-contents/containerSyncWatermarkPersistence";
export { defaultContainerContentsPersistence };

export function createContainerParentSyncLane(
  parentId: string | null,
): ContainerSyncWatermarkLane {
  return containerParentSyncLane(parentId);
}

export function createContainerContentsSyncLane(
  containerId: string,
): ContainerSyncWatermarkLane {
  return containerContentsSyncLane(containerId);
}

export function resolveAtomicContainerSave(
  persistence: ContainerContentsPersistence,
): NonNullable<
  ContainerContentsPersistence["saveContainerWithPendingUpdate"]
> | null {
  const saveContainerWithPendingUpdate =
    persistence.saveContainerWithPendingUpdate;
  if (!saveContainerWithPendingUpdate) return null;
  const inheritedSqlAtomicSave =
    saveContainerWithPendingUpdate ===
      defaultContainerContentsPersistence.saveContainerWithPendingUpdate &&
    (persistence.saveContainer !==
      defaultContainerContentsPersistence.saveContainer ||
      persistence.enqueuePendingUpdate !==
        defaultContainerContentsPersistence.enqueuePendingUpdate);
  return inheritedSqlAtomicSave
    ? null
    : saveContainerWithPendingUpdate.bind(persistence);
}
