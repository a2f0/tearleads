import type {
  ContainerDocumentObjectSyncState,
  ContainerDocumentObjectSyncStatus,
  LocalSyncNotice,
  PendingWriteQueueItem,
  SyncRefusalCode,
} from "@tearleads/client-sdk";
import type { MiniAppNoticeBannerTone } from "../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../labels";

export type DocumentBannerActionId =
  | "restore"
  | "move-to-folder"
  | "save-copy"
  | "retry-sync"
  | "cancel-move"
  | "enable-2fa"
  | "open-billing"
  | "inspect-outgoing"
  | "discard-local-edits"
  | "discard-local-copy";

export interface DocumentAttentionBanner {
  readonly actions: ReadonlyArray<DocumentBannerActionId>;
  readonly description: string;
  readonly readOnly: boolean;
  readonly title: string;
  readonly tone: MiniAppNoticeBannerTone;
}

const REFUSAL_REASON_LABELS: Record<SyncRefusalCode, string | null> = {
  ancestor_repair_inaccessible:
    EXPLORER_LABELS.writeQueueRefusalAncestorRepairInaccessible,
  attachment_upload_failed:
    EXPLORER_LABELS.writeQueueRefusalAttachmentUploadFailed,
  awaiting_parent_listing:
    EXPLORER_LABELS.writeQueueEntryReasonAwaitingParentListing,
  billing_paused: EXPLORER_LABELS.writeQueueRefusalBillingPaused,
  carried_rekey_limit_reached:
    EXPLORER_LABELS.writeQueueRefusalCarriedRekeyLimitReached,
  container_cycle: EXPLORER_LABELS.writeQueueEntryReasonContainerCycle,
  destination_deleted: EXPLORER_LABELS.writeQueueRefusalDestinationDeleted,
  folder_move_refused: EXPLORER_LABELS.writeQueueRefusalFolderMoveRefused,
  folder_role_refuted: EXPLORER_LABELS.writeQueueRefusalFolderRoleRefuted,
  foreign_container_create:
    EXPLORER_LABELS.writeQueueRefusalForeignContainerCreate,
  foreign_document_create:
    EXPLORER_LABELS.writeQueueRefusalForeignDocumentCreate,
  incoming_update_quarantined:
    EXPLORER_LABELS.writeQueueRefusalIncomingUpdateQuarantined,
  key_epoch_limit: EXPLORER_LABELS.writeQueueRefusalKeyEpochLimit,
  missing_local_container:
    EXPLORER_LABELS.writeQueueRefusalMissingLocalContainer,
  move_access_denied: EXPLORER_LABELS.writeQueueRefusalMoveAccessDenied,
  move_partially_applied: EXPLORER_LABELS.writeQueueRefusalMovePartiallyApplied,
  parent_not_synced: EXPLORER_LABELS.writeQueueRefusalParentNotSynced,
  path_too_deep: EXPLORER_LABELS.writeQueueEntryReasonPathTooDeep,
  peer_ownership_terminal:
    EXPLORER_LABELS.writeQueueRefusalPeerOwnershipTerminal,
  rekey_attempts_exhausted:
    EXPLORER_LABELS.writeQueueRefusalRekeyAttemptsExhausted,
  remote_not_found_uncoded:
    EXPLORER_LABELS.writeQueueRefusalRemoteNotFoundUncoded,
  remotely_purged: EXPLORER_LABELS.writeQueueRefusalRemotelyPurged,
  request_too_large: EXPLORER_LABELS.writeQueueRefusalRequestTooLarge,
  revalidation_refused: EXPLORER_LABELS.writeQueueRefusalRevalidationRefused,
  server_rejected: null,
  slot_taken: EXPLORER_LABELS.writeQueueEntryReasonSlotTaken,
  two_factor_required: EXPLORER_LABELS.writeQueueRefusalTwoFactorRequired,
  write_access_denied: EXPLORER_LABELS.writeQueueRefusalWriteAccessDenied,
};

/** Canonical plain-English reason for a typed refusal or hold code. */
export function getSyncRefusalReasonLabel(
  code: SyncRefusalCode,
): string | null {
  return REFUSAL_REASON_LABELS[code];
}

export function getDocumentSyncStatusLabel(
  status: ContainerDocumentObjectSyncStatus,
): string {
  switch (status) {
    case "synced":
      return EXPLORER_LABELS.syncStateSynced;
    case "local-only":
      return EXPLORER_LABELS.syncStateLocal;
    case "pending":
      return EXPLORER_LABELS.syncStatePending;
    case "blocked":
      return EXPLORER_LABELS.writeQueueBlockedStatus;
    case "error":
      return EXPLORER_LABELS.syncStateError;
  }
}

const DOCUMENT_ATTENTION_ACTION_LABELS: Record<DocumentBannerActionId, string> =
  {
    "cancel-move": EXPLORER_LABELS.writeQueueCancelMoveAction,
    "discard-local-copy": EXPLORER_LABELS.documentDiscardLocalCopyAction,
    "discard-local-edits": EXPLORER_LABELS.writeQueueDiscardAction,
    "enable-2fa": EXPLORER_LABELS.writeQueueEnableTwoFactorAction,
    "inspect-outgoing": EXPLORER_LABELS.writeQueueInspectOutgoingAction,
    "move-to-folder": EXPLORER_LABELS.documentMoveToFolderAction,
    "open-billing": EXPLORER_LABELS.writeQueueOpenBillingAction,
    restore: EXPLORER_LABELS.documentRestoreAction,
    "retry-sync": EXPLORER_LABELS.writeQueueRetryAction,
    "save-copy": EXPLORER_LABELS.documentSaveCopyAction,
  };

export function getDocumentAttentionActionLabel(
  actionId: DocumentBannerActionId,
): string {
  return DOCUMENT_ATTENTION_ACTION_LABELS[actionId];
}

export interface DocumentAttentionInput {
  readonly canMove: boolean;
  readonly canSaveCopy: boolean;
  readonly hasDiscardableLocalEdits: boolean;
  readonly hasPendingMove: boolean;
  readonly inTrash: boolean;
  readonly isDetachedOrganization: boolean;
  readonly isOrphaned: boolean;
  readonly syncState: ContainerDocumentObjectSyncState;
}

function resolveOrphanedOrPurgedBanner(
  input: DocumentAttentionInput,
  saveCopyActions: ReadonlyArray<DocumentBannerActionId>,
): DocumentAttentionBanner | null {
  if (input.syncState.refusalCode === "remotely_purged") {
    return {
      actions: [...saveCopyActions, "discard-local-copy"],
      description:
        "Permanently deleted remotely — your offline edits were kept on this device.",
      readOnly: true,
      title: "Permanently deleted remotely",
      tone: "warning",
    };
  }
  if (!input.isOrphaned) return null;
  return {
    actions: [
      ...(input.canMove && !input.isDetachedOrganization
        ? (["move-to-folder"] as const)
        : []),
      ...saveCopyActions,
      "discard-local-copy",
    ],
    description: input.isDetachedOrganization
      ? "You no longer have access to this organization. Your copy is saved only on this device."
      : "Original folder is no longer accessible. Your copy is saved only on this device.",
    readOnly: true,
    title: input.isDetachedOrganization
      ? "Organization no longer accessible"
      : "Saved only on this device",
    tone: "warning",
  };
}

function resolveWriteDeniedOrTrashBanner(
  input: DocumentAttentionInput,
  saveCopyActions: ReadonlyArray<DocumentBannerActionId>,
): DocumentAttentionBanner | null {
  if (input.syncState.refusalCode === "write_access_denied") {
    return {
      actions: [
        ...saveCopyActions,
        "retry-sync",
        ...(input.hasPendingMove ? (["cancel-move"] as const) : []),
        ...(input.hasDiscardableLocalEdits
          ? (["discard-local-edits"] as const)
          : []),
        "inspect-outgoing",
      ],
      description:
        "Write access was revoked — changes are saved only on this device.",
      readOnly: true,
      title: "Write access revoked",
      tone: "warning",
    };
  }
  if (!input.inTrash) return null;
  return {
    actions: [
      ...(input.canMove ? (["restore"] as const) : []),
      ...saveCopyActions,
    ],
    description: "In Trash — restore to edit.",
    readOnly: true,
    title: "In Trash",
    tone: "info",
  };
}

function resolvePolicyOrLimitBanner(
  input: DocumentAttentionInput,
  saveCopyActions: ReadonlyArray<DocumentBannerActionId>,
  reason: string | null,
): DocumentAttentionBanner | null {
  const { category, refusalCode: code } = input.syncState;
  if (code === "two_factor_required") {
    return {
      actions: ["enable-2fa", "inspect-outgoing"],
      description:
        reason ?? "Two-factor authentication is required before syncing.",
      readOnly: false,
      title: "Two-factor authentication required",
      tone: "info",
    };
  }
  if (code === "billing_paused") {
    return {
      actions: ["open-billing", "inspect-outgoing"],
      description:
        reason ?? "Update billing for this organization to resume syncing.",
      readOnly: false,
      title: "Sync paused for billing",
      tone: "info",
    };
  }
  if (category !== "limit-exceeded") return null;
  return {
    actions: [
      ...(input.hasPendingMove ? (["cancel-move"] as const) : []),
      ...saveCopyActions,
      ...(input.hasDiscardableLocalEdits
        ? (["discard-local-edits"] as const)
        : []),
      "inspect-outgoing",
    ],
    description: reason ?? "A sync limit prevented this change from uploading.",
    readOnly: false,
    title:
      code === "destination_deleted"
        ? "Move destination unavailable"
        : "Sync limit exceeded",
    tone: "warning",
  };
}

function resolveForeignCreateBanner(
  input: DocumentAttentionInput,
  saveCopyActions: ReadonlyArray<DocumentBannerActionId>,
  reason: string | null,
): DocumentAttentionBanner | null {
  if (input.syncState.refusalCode !== "foreign_document_create") return null;
  return {
    actions: [...saveCopyActions, "discard-local-copy", "inspect-outgoing"],
    description:
      reason ??
      input.syncState.lastError ??
      EXPLORER_LABELS.writeQueueRefusalForeignDocumentCreate,
    readOnly: false,
    title: "Cannot sync this copy",
    tone: "error",
  };
}

function buildSyncProblemActions(
  input: DocumentAttentionInput,
  saveCopyActions: ReadonlyArray<DocumentBannerActionId>,
): ReadonlyArray<DocumentBannerActionId> {
  const code = input.syncState.refusalCode;
  const canRetry = code === null || !isNonRetryableRefusal(code);
  return [
    ...(canRetry ? (["retry-sync"] as const) : []),
    ...(input.hasPendingMove ? (["cancel-move"] as const) : []),
    ...saveCopyActions,
    ...(input.hasDiscardableLocalEdits
      ? (["discard-local-edits"] as const)
      : []),
    "inspect-outgoing",
  ];
}

function resolveMoveOrProblemBanner(
  input: DocumentAttentionInput,
  saveCopyActions: ReadonlyArray<DocumentBannerActionId>,
  reason: string | null,
): DocumentAttentionBanner | null {
  const { category, lastError, refusalCode: code, status } = input.syncState;
  if (code === "move_access_denied" || code === "move_partially_applied") {
    return {
      actions: [
        "retry-sync",
        ...(input.hasPendingMove ? (["cancel-move"] as const) : []),
        "inspect-outgoing",
      ],
      description: reason ?? "This move could not complete.",
      readOnly: false,
      title: "Move could not complete",
      tone: "warning",
    };
  }
  if (status === "error" || category === "sync-problem") {
    return {
      actions: buildSyncProblemActions(input, saveCopyActions),
      description: reason ?? lastError ?? "Changes could not sync.",
      readOnly: false,
      title: "Sync problem",
      tone: "error",
    };
  }
  if (status !== "blocked") return null;
  return {
    actions: ["inspect-outgoing"],
    description: reason ?? EXPLORER_LABELS.writeQueueEntryReasonBlocked,
    readOnly: false,
    title: "Waiting to sync",
    tone: "info",
  };
}

/**
 * Pure mapper turning a document's lifecycle state and typed refusal/category
 * into an inline banner, effective read-only lock, and allowed recovery actions.
 * Never inspects free-text `lastError` to choose behavior.
 */
export function resolveDocumentAttentionBanner(
  input: DocumentAttentionInput,
): DocumentAttentionBanner | null {
  const saveCopyActions: ReadonlyArray<DocumentBannerActionId> =
    input.canSaveCopy ? ["save-copy"] : [];
  const reason = input.syncState.refusalCode
    ? getSyncRefusalReasonLabel(input.syncState.refusalCode)
    : null;
  const lost = resolveOrphanedOrPurgedBanner(input, saveCopyActions);
  if (lost) return lost;
  const banner =
    resolveWriteDeniedOrTrashBanner(input, saveCopyActions) ??
    resolvePolicyOrLimitBanner(input, saveCopyActions, reason) ??
    resolveForeignCreateBanner(input, saveCopyActions, reason) ??
    resolveMoveOrProblemBanner(input, saveCopyActions, reason);
  if (!banner || !input.hasPendingMove) return banner;
  return {
    ...banner,
    actions: banner.actions.includes("cancel-move")
      ? banner.actions
      : ["cancel-move", ...banner.actions],
    description: `${banner.description} ${EXPLORER_LABELS.writeQueueRefusedMoveHint}`,
  };
}

export interface LocalSyncNoticePresentation {
  readonly description: string;
  readonly title: string;
  readonly tone: MiniAppNoticeBannerTone;
}

export function getLocalSyncNoticePresentation(
  notice: LocalSyncNotice,
): LocalSyncNoticePresentation {
  switch (notice.kind) {
    case "container_move_reverted": {
      const description =
        notice.refusalCode === "carried_rekey_limit_reached"
          ? EXPLORER_LABELS.writeQueueRevertedCarriedRekeyLimitReached
          : (notice.refusalCode &&
              getSyncRefusalReasonLabel(notice.refusalCode)) ||
            "A queued folder move could not be applied and was returned to its previous location.";
      return { description, title: "Folder move reverted", tone: "warning" };
    }
    case "folders_left_out":
      return {
        description: notice.message,
        title: "Deleted folders kept their old keys",
        tone: "warning",
      };
  }
}

export interface WriteQueueEntryCapabilities {
  readonly canCancelContainerMove: boolean;
  readonly canCancelDocumentMove: boolean;
  readonly canDiscardBlockedContainerCreate: boolean;
  readonly canDiscardLocalCopy: boolean;
  readonly canDiscardLocalEdits: boolean;
  readonly canEnableTwoFactor: boolean;
  readonly canOpenBilling: boolean;
  readonly canRetry: boolean;
  readonly canSaveCopy: boolean;
}

function isNonRetryableRefusal(code: SyncRefusalCode): boolean {
  switch (code) {
    case "carried_rekey_limit_reached":
    case "folder_role_refuted":
    case "foreign_container_create":
    case "foreign_document_create":
    case "path_too_deep":
    case "remotely_purged":
      return true;
    default:
      return false;
  }
}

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
    canDiscardBlockedContainerCreate:
      isContainer &&
      (item.remoteId === null || codes.has("foreign_container_create")) &&
      hasTerminalCreateFailure(item),
    canDiscardLocalCopy:
      isDocument &&
      (item.containerId === null ||
        (item.remoteId === null && hasTerminalCreateFailure(item))),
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
      !Array.from(codes).some(isNonRetryableRefusal) &&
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
