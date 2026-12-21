import type {
  PendingWriteQueueItem,
  SyncRefusalCode,
} from "@tearleads/client-sdk";

export interface WriteQueueEntryCapabilities {
  readonly canCancelContainerMove: boolean;
  readonly canCancelDocumentMove: boolean;
  readonly canConfirmHeldPlace: boolean;
  readonly canDiscardBlockedContainerCreate: boolean;
  readonly canDiscardLocalCopy: boolean;
  readonly canDiscardLocalEdits: boolean;
  readonly canEnableTwoFactor: boolean;
  readonly canOpenBilling: boolean;
  readonly canRetry: boolean;
  readonly canSaveCopy: boolean;
}

export const NON_RETRYABLE_REFUSALS: ReadonlySet<SyncRefusalCode> = new Set([
  "folder_place_changed",
  "folder_role_refuted",
  "foreign_container_create",
  "foreign_document_create",
  "remotely_purged",
]);

const TRANSIENT_CREATE_HOLDS: ReadonlySet<SyncRefusalCode> = new Set([
  "awaiting_parent_listing",
  "billing_paused",
  "folder_move_refused",
  "parent_not_synced",
  "slot_taken",
  "two_factor_required",
]);

function hasTerminalOrRefusedMoveOperation(
  item: PendingWriteQueueItem,
): boolean {
  return item.operations.some(
    (operation) =>
      operation.kind === "move" &&
      (operation.status === "blocked" ||
        operation.refusalCode !== null ||
        operation.lastError !== null),
  );
}

function hasTerminalCreateFailure(item: PendingWriteQueueItem): boolean {
  return item.operations.some(
    (operation) =>
      operation.kind === "create" &&
      ((operation.refusalCode !== null &&
        !TRANSIENT_CREATE_HOLDS.has(operation.refusalCode)) ||
        (operation.status === "blocked" && operation.lastError !== null)),
  );
}

function collectItemRefusalCodes(
  item: PendingWriteQueueItem,
): ReadonlySet<SyncRefusalCode> {
  const codes = new Set<SyncRefusalCode>();
  if (item.primaryRefusalCode) codes.add(item.primaryRefusalCode);
  if (item.heldPlace !== undefined) codes.add("folder_place_changed");
  for (const operation of item.operations) {
    if (operation.refusalCode) codes.add(operation.refusalCode);
  }
  return codes;
}

/**
 * Resolves which recovery actions apply to a durable write-queue entry without
 * inspecting free-text errors. Matches the SDK escape-hatch preconditions.
 */
export function resolveWriteQueueEntryCapabilities(params: {
  readonly billingBlocked: boolean;
  readonly item: PendingWriteQueueItem;
}): WriteQueueEntryCapabilities {
  const { billingBlocked, item } = params;
  const codes = collectItemRefusalCodes(item);
  const hasMove = item.operations.some((op) => op.kind === "move");
  const isRemotelyPurged = codes.has("remotely_purged");
  const isDocument = item.objectKind === "document";
  const isContainer = item.objectKind === "container";
  const isRecoveryDocument =
    isDocument &&
    (item.containerId === null ||
      item.status === "error" ||
      item.status === "blocked");

  return {
    canCancelContainerMove:
      isContainer && hasTerminalOrRefusedMoveOperation(item),
    canCancelDocumentMove:
      isDocument && hasTerminalOrRefusedMoveOperation(item),
    canConfirmHeldPlace: item.heldPlace !== undefined,
    canDiscardBlockedContainerCreate:
      isContainer &&
      (item.remoteId === null || codes.has("foreign_container_create")) &&
      hasTerminalCreateFailure(item),
    canDiscardLocalCopy:
      isDocument &&
      (item.containerId === null ||
        (item.remoteId === null &&
          (hasTerminalCreateFailure(item) || item.heldPlace !== undefined))),
    canDiscardLocalEdits:
      isDocument &&
      item.remoteId !== null &&
      item.containerId !== null &&
      !hasMove &&
      !isRemotelyPurged &&
      item.operations.some((op) => op.kind !== "revalidation"),
    canEnableTwoFactor: codes.has("two_factor_required"),
    canOpenBilling: billingBlocked || codes.has("billing_paused"),
    canRetry:
      !Array.from(codes).some((code) => NON_RETRYABLE_REFUSALS.has(code)) &&
      !(
        isContainer &&
        item.operations.some(
          (op) =>
            op.kind === "create" &&
            op.status === "blocked" &&
            op.refusalCode === "revalidation_refused",
        )
      ),
    canSaveCopy: isRecoveryDocument,
  };
}
