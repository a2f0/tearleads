import type {
  ContainerNode,
  PendingHeldPlace,
  PendingWriteQueueItem,
  PendingWriteQueueOperation,
  SyncRefusalCode,
} from "@tearleads/client-sdk";
import { formatContainerPath } from "../../../shared/containers/containerTreeModel";
import {
  EXPLORER_LABELS,
  getExplorerWriteQueueAttachmentLabel,
  getExplorerWriteQueueLeaverReason,
  getExplorerWriteQueueMetadataUpdateLabel,
  getExplorerWriteQueueUpdateLabel,
} from "../../labels";
import { getSyncRefusalReasonLabel } from "../../shared/syncAttentionPresentation";

export function getOperationLabel(
  operation: PendingWriteQueueOperation,
  item: PendingWriteQueueItem,
  containerNamesById: ReadonlyMap<string, string>,
): string {
  if (operation.kind === "attachment") {
    return getExplorerWriteQueueAttachmentLabel(
      operation.count,
      operation.byteLength,
    );
  }
  if (operation.kind === "create") {
    return EXPLORER_LABELS.writeQueueCreateOperation;
  }
  if (operation.kind === "deferred-update") {
    return EXPLORER_LABELS.writeQueueDeferredUpdateOperation;
  }
  if (operation.kind === "revalidation") {
    return EXPLORER_LABELS.writeQueueRevalidationOperation;
  }
  if (operation.kind === "move") {
    const target = operation.targetContainerId
      ? (containerNamesById.get(operation.targetContainerId) ??
        operation.targetContainerId)
      : null;
    return target
      ? `${EXPLORER_LABELS.writeQueueMoveOperation} ${EXPLORER_LABELS.writeQueueTargetPrefix} ${target}`
      : EXPLORER_LABELS.writeQueueMoveOperation;
  }

  return item.objectKind === "container"
    ? getExplorerWriteQueueMetadataUpdateLabel(operation.count)
    : getExplorerWriteQueueUpdateLabel(operation.count);
}

export function getOperationsLabel(
  item: PendingWriteQueueItem,
  containerNamesById: ReadonlyMap<string, string>,
): string {
  return item.operations
    .map((operation) => getOperationLabel(operation, item, containerNamesById))
    .join(" · ");
}

function getObjectTypeLabel(
  objectKind: PendingWriteQueueItem["objectKind"],
): string {
  if (objectKind === "container") {
    return EXPLORER_LABELS.writeQueueContainerType;
  }
  if (objectKind === "document") {
    return EXPLORER_LABELS.writeQueueDocumentType;
  }
  return EXPLORER_LABELS.writeQueueUnknownObjectType;
}

/** The entry's type; an unrecognized one reads as its namespace. */
export function getWriteQueueItemTypeLabel(
  item: PendingWriteQueueItem,
): string {
  return item.objectKind === "unknown" && item.namespace
    ? item.namespace
    : getObjectTypeLabel(item.objectKind);
}

/** The entry's type and id, as the line under its name reads them. */
export function getWriteQueueItemIdentity(item: PendingWriteQueueItem): string {
  return `${getWriteQueueItemTypeLabel(item)} · ${item.localId}`;
}

export function getStatusLabel(
  status: PendingWriteQueueItem["status"],
): string {
  if (status === "error") {
    return EXPLORER_LABELS.writeQueueErrorStatus;
  }
  if (status === "blocked") {
    return EXPLORER_LABELS.writeQueueBlockedStatus;
  }
  return EXPLORER_LABELS.writeQueuePendingStatus;
}

export function getWriteQueueItemName(item: PendingWriteQueueItem): string {
  const displayName = item.name?.trim() ?? "";
  return displayName.length > 0 ? displayName : item.localId;
}

/** The path of the folder that has an item once its move is cancelled, or "". */
export function getMoveReturnPath(
  nodes: ReadonlyArray<ContainerNode>,
  returnContainerId: string | null | undefined,
): string {
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  return formatContainerPath(nodesById, returnContainerId);
}

/**
 * Formats the verified signed folder path for a held-place confirmation prompt.
 * Falls back to local folder names or an explicit unlisted-folder label when
 * an ancestor is not present in the local folder listing.
 */
export function formatHeldPlacePath(
  heldPlace: PendingHeldPlace | null | undefined,
  containerNamesById: ReadonlyMap<string, string>,
): string {
  if (!heldPlace || heldPlace.containerIds.length === 0) return "";
  return heldPlace.containerIds
    .map((id, index) => {
      const fromEngine = heldPlace.containerNames[index]?.trim() ?? "";
      if (fromEngine.length > 0) return fromEngine;
      const fromTree = containerNamesById.get(id)?.trim() ?? "";
      if (fromTree.length > 0) return fromTree;
      return `Unlisted folder (${id})`;
    })
    .join(" / ");
}

export function formatHeldPlacePathFromNodes(
  heldPlace: PendingHeldPlace | null | undefined,
  nodes: ReadonlyArray<ContainerNode>,
): string {
  if (!heldPlace || heldPlace.containerIds.length === 0) return "";
  const namesById = new Map(nodes.map((node) => [node.id, node.name]));
  return formatHeldPlacePath(heldPlace, namesById);
}

/** Human-readable reason for a typed refusal or hold on a queued operation. */
export function getBlockedReasonLabel(code: SyncRefusalCode): string | null {
  return getSyncRefusalReasonLabel(code);
}

/** What the operation's last try ended with, whether or not it was refused. */
export function getOperationError(
  operation: PendingWriteQueueOperation,
): string | null {
  return operation.lastError ?? operation.lastTryError ?? null;
}

/** What has to leave a folder on the server first, if its move is kept back for that. */
export function getLeaverReason(item: PendingWriteQueueItem): string | null {
  const leaver = item.operations.find((operation) => operation.leaver)?.leaver;
  return leaver ? getExplorerWriteQueueLeaverReason(leaver) : null;
}

/** The entry's first stored error, or else how the first failed try ended. */
function getWriteQueueItemError(item: PendingWriteQueueItem): string | null {
  const stored = item.operations.find((operation) => operation.lastError);
  return (
    stored?.lastError ??
    item.operations.map(getOperationError).find(Boolean) ??
    null
  );
}

/** The highest-priority typed refusal reason or error explaining why an entry is waiting. */
export function getWriteQueueItemDetail(
  item: PendingWriteQueueItem,
): string | null {
  if (item.primaryRefusalCode !== null) {
    const primaryLabel = getBlockedReasonLabel(item.primaryRefusalCode);
    if (primaryLabel !== null) return primaryLabel;
    const primaryError = item.operations.find(
      (operation) =>
        operation.refusalCode === item.primaryRefusalCode &&
        operation.lastError,
    )?.lastError;
    if (primaryError) return primaryError;
  }
  for (const operation of item.operations) {
    if (operation.refusalCode !== null) {
      const label = getBlockedReasonLabel(operation.refusalCode);
      if (label !== null) return label;
    }
  }
  return getWriteQueueItemError(item) ?? getLeaverReason(item);
}

/** Every queued write the entries hold, across their operations. */
export function countWriteQueueWrites(
  items: ReadonlyArray<PendingWriteQueueItem>,
): number {
  return items.reduce(
    (total, item) =>
      total +
      item.operations.reduce(
        (operationTotal, operation) => operationTotal + operation.count,
        0,
      ),
    0,
  );
}

// The entry's full identity: pending writes are grouped by
// (objectKind, namespace, localId), so a localId alone can be ambiguous (e.g.
// two unrecognized namespaces). This same key backs the row key, the detail
// route, and the detail lookup so they can never disagree about which entry is
// meant.
export function getWriteQueueItemKey(
  item: Pick<PendingWriteQueueItem, "localId" | "namespace" | "objectKind">,
): string {
  return `${item.objectKind}:${item.namespace ?? ""}:${item.localId}`;
}

/** Canonical Outgoing route key for a persisted Explorer document. */
export function getDocumentWriteQueueEntryKey(localId: string): string {
  return getWriteQueueItemKey({
    localId,
    namespace: null,
    objectKind: "document",
  });
}
