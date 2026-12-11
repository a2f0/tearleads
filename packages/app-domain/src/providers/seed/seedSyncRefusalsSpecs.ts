import { clientSQLiteSchema } from "@tearleads/client-sdk/sqlite";

// Compile-time column checks for tables exposed on `clientSQLiteSchema`
// (`containers`, `dormant_container_metadata`, `documents`,
// `document_projection`, `document_container_projection`, `local_intents`,
// `local_sync_notices`). Tables outside `clientSQLiteSchema`
// (`document_history_updates`, `document_history_checkpoints`,
// `document_void_updates`, `document_peer_preemptions`) are exercised
// end-to-end by `seedSyncRefusals.e2e.test.ts`.
const S = clientSQLiteSchema;

export const REFUSAL_SCHEMA_COLUMNS = {
  containerId: S.dormantContainerMetadata.containerId.name,
  containerMetadataDocId: S.containers.metadataDocumentId.name,
  containerOrgId: S.containers.organizationId.name,
  containerParentId: S.containers.parentId.name,
  containerPk: S.containers.id.name,
  containerUpdatedAt: S.containers.localUpdatedAt.name,
  docAccessStateHash: S.documents.accessStateHash.name,
  docAppKind: S.documents.appKind.name,
  docId: S.documents.documentId.name,
  docLocalId: S.documents.localId.name,
  docPendingBase: S.documents.pendingBaseVersion.name,
  docSnapshotEnd: S.documents.snapshotEndVersion.name,
  docSyncAttemptedAt: S.documents.syncFailureAttemptedAt.name,
  docSyncCode: S.documents.syncFailureCode.name,
  docSyncMessage: S.documents.syncFailureMessage.name,
  docUpdatedAt: S.documents.updatedAt.name,
  dormantOrgId: S.dormantContainerMetadata.organizationId.name,
  dormantRetainedAt: S.dormantContainerMetadata.retainedAt.name,
  intentCreatedAt: S.localIntents.createdAt.name,
  intentFailureCode: S.localIntents.failureCode.name,
  intentHoldKind: S.localIntents.holdKind.name,
  intentId: S.localIntents.id.name,
  intentLane: S.localIntents.lane.name,
  intentLastAttemptedAt: S.localIntents.lastAttemptedAt.name,
  intentLastError: S.localIntents.lastError.name,
  intentLocalId: S.localIntents.localId.name,
  intentReplaceLinked: S.localIntents.replaceLinkedContainers.name,
  intentSourceContainerId: S.localIntents.sourceContainerId.name,
  intentSubjectId: S.localIntents.subjectId.name,
  intentSyncStatus: S.localIntents.syncStatus.name,
  intentTargetContainerId: S.localIntents.targetContainerId.name,
  intentType: S.localIntents.intentType.name,
  intentUpdatedAt: S.localIntents.updatedAt.name,
  noticeCreatedAt: S.localSyncNotices.createdAt.name,
  noticeId: S.localSyncNotices.id.name,
  noticeKind: S.localSyncNotices.kind.name,
  noticeMessage: S.localSyncNotices.message.name,
  noticeObjectId: S.localSyncNotices.objectId.name,
  noticeOrgId: S.localSyncNotices.organizationId.name,
  noticeRefusalCode: S.localSyncNotices.refusalCode.name,
  projContainerId: S.documentProjection.containerId.name,
  projDocId: S.documentProjection.documentId.name,
  projLocalId: S.documentProjection.localId.name,
  projOrgId: S.documentProjection.organizationId.name,
  projTitle: S.documentProjection.title.name,
  projUpdatedAt: S.documentProjection.updatedAt.name,
} as const;

export interface DocumentRefusalSpec {
  readonly body: string;
  readonly code: string;
  readonly key: string;
  readonly message: string;
  readonly title: string;
}

export const OUTBOUND_DOCUMENT_REFUSALS: readonly DocumentRefusalSpec[] = [
  {
    body: "Queued offline edit rejected because write access on this folder was revoked (403).",
    code: "write_access_denied",
    key: "write-access-denied",
    message:
      "Write access was revoked on this folder (403). Save a copy to a writable folder or discard local changes.",
    title: "Refusal: Write Access Denied",
  },
  {
    body: "Queued offline edit waiting until two-factor authentication is completed for this organization.",
    code: "two_factor_required",
    key: "two-factor-required",
    message:
      "This organization requires two-factor authentication before accepting edits (403).",
    title: "Refusal: Two-Factor Required",
  },
  {
    body: "Queued edit rejected with HTTP 413 because the encrypted update exceeded the server payload limit.",
    code: "request_too_large",
    key: "request-too-large",
    message:
      "Update payload exceeded the server size limit (413). Split the edit or save a trimmed copy.",
    title: "Refusal: Request Too Large",
  },
  {
    body: "Queued edit paused after repeated update-ID rekey attempts failed following lost acknowledgements.",
    code: "rekey_attempts_exhausted",
    key: "rekey-attempts-exhausted",
    message:
      "Repeated update ID rekey attempts were exhausted after lost acknowledgements.",
    title: "Refusal: Rekey Attempts Exhausted",
  },
  {
    body: "Queued edit builds on another writer's change that a server restore lost. It stays refused until that writer edits the document again and this edit is retried.",
    code: "peer_ownership_terminal",
    key: "original-writer-offline",
    message:
      "This edit depends on another writer's changes the server has not committed (409).",
    title: "Refusal: Original Writer Offline",
  },
];

export interface RefusedMoveSpec {
  readonly body: string;
  readonly failureCode: string;
  readonly key: string;
  readonly lastError: string;
  readonly title: string;
}

// Stored with sync_status = 'unavailable' so background move replay never
// issues doomed network writes or overwrites the refusal code online while
// still surfacing each typed refusal code in Explorer, Document Info, and
// Outgoing (and remaining cancellable via Cancel move).
export const REFUSED_DOCUMENT_MOVES: readonly RefusedMoveSpec[] = [
  {
    body: "Move intent denied by the server because the destination folder is read-only or inaccessible.",
    failureCode: "move_access_denied",
    key: "move-access-denied",
    lastError:
      "Destination folder no longer grants write access for moving this document (403).",
    title: "Refused Move: Access Denied",
  },
  {
    body: "Move linked the destination folder but unlinking the source folder failed; cancel or retry from Explorer/Outgoing.",
    failureCode: "move_partially_applied",
    key: "move-partially-applied",
    lastError:
      "Document was linked to the destination, but unlinking the source folder failed.",
    title: "Refused Move: Partially Applied",
  },
  {
    body: "Target folder was deleted on the server before this offline move replayed.",
    failureCode: "destination_deleted",
    key: "move-destination-deleted",
    lastError:
      "Target folder was deleted on the server before this move could sync.",
    title: "Refused Move: Destination Deleted",
  },
];
