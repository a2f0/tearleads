import { CREATE_INTENT_HOLD_KINDS } from "../../../data/containers/shared/createIntentHoldMachine";
import {
  parseSyncRefusalCode,
  type SyncRefusalCode,
} from "../../../data/sync/syncAttention";
import type { PendingWriteQueueOperationKind } from "./pendingWritesTypes";

function parseCreateHoldRefusalCode(
  holdKind: string | null,
): SyncRefusalCode | null {
  switch (holdKind) {
    case CREATE_INTENT_HOLD_KINDS.awaitingParentListing:
      return "awaiting_parent_listing";
    case CREATE_INTENT_HOLD_KINDS.slotTaken:
      return "slot_taken";
    case CREATE_INTENT_HOLD_KINDS.pathTooDeep:
      return "path_too_deep";
    default:
      return null;
  }
}

export function resolvePendingWriteRefusalCode(input: {
  readonly failureCode: string | null;
  readonly holdKind: string | null;
  readonly intentSyncStatus: string | null;
  readonly lastError: string | null;
  readonly operationKind: PendingWriteQueueOperationKind;
}): SyncRefusalCode | null {
  const holdCode = parseCreateHoldRefusalCode(input.holdKind);
  if (holdCode) {
    return holdCode;
  }
  const explicitCode = parseSyncRefusalCode(input.failureCode);
  if (explicitCode) {
    return explicitCode;
  }
  if (input.intentSyncStatus === "unavailable") {
    return "destination_deleted";
  }
  if (input.intentSyncStatus === "blocked") {
    return "missing_local_container";
  }
  if (input.intentSyncStatus === "denied") {
    return "move_access_denied";
  }
  if (input.lastError !== null) {
    return input.operationKind === "revalidation"
      ? "revalidation_refused"
      : "server_rejected";
  }
  return null;
}
