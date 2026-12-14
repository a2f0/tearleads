import type {
  EngineCancelContainerMoveResult,
  EngineContainerNodeResult,
  EngineCreateChildContainerResult,
  EngineDeleteContainerResult,
  EngineDiscardBlockedContainerCreateResult,
  EngineMoveContainerResult,
  EnginePurgeContainerResult,
  EnginePurgeDocumentResult,
  EngineRelinkDocumentResult,
  EngineRestoreDocumentContentResult,
  EngineSeedLocalContinuityResult,
  EngineSeedLocalSyncRefusalsResult,
  EngineSeedVerifyLocalResult,
} from "./engineMutationTypes";
import {
  asRecord,
  decodeStringArray,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import { decodeSyncStatus } from "./engineWasmSyncDecoders";
import { decodeProjectionContainerNode } from "./engineWorkflowDecoders";

export function decodeCreateChildContainer(
  res: Record<string, unknown>,
): EngineCreateChildContainerResult {
  const ctx = "createChildContainer";
  return {
    container: decodeProjectionContainerNode(prop(res, "container")),
    intentEnqueued: reqBoolean(res, "intentEnqueued", ctx),
  };
}

export function decodeEnsureSystemContainer(res: Record<string, unknown>) {
  const ctx = "ensureSystemContainer";
  return {
    container: decodeProjectionContainerNode(prop(res, "container")),
    created: reqBoolean(res, "created", ctx),
    intentEnqueued: reqBoolean(res, "intentEnqueued", ctx),
    metadataUpdated: reqBoolean(res, "metadataUpdated", ctx),
    promoted: reqBoolean(res, "promoted", ctx),
  };
}

export function decodeContainerNodeResult(
  res: Record<string, unknown>,
): EngineContainerNodeResult {
  return { container: decodeProjectionContainerNode(prop(res, "container")) };
}

export function decodeMoveContainer(
  res: Record<string, unknown>,
): EngineMoveContainerResult {
  const ctx = "moveContainer";
  return {
    container: decodeProjectionContainerNode(prop(res, "container")),
    intentEnqueued: reqBoolean(res, "intentEnqueued", ctx),
    moved: reqBoolean(res, "moved", ctx),
    previousParentId: reqString(res, "previousParentId", ctx),
  };
}

export function decodeCancelContainerMove(
  res: Record<string, unknown>,
): EngineCancelContainerMoveResult {
  const ctx = "cancelContainerMove";
  return {
    cancelled: reqBoolean(res, "cancelled", ctx),
    container: decodeProjectionContainerNode(prop(res, "container")),
    restoredParentId: optStringOrNull(res, "restoredParentId", ctx),
  };
}

export function decodeDiscardBlockedContainerCreate(
  res: Record<string, unknown>,
): EngineDiscardBlockedContainerCreateResult {
  const ctx = "discardBlockedContainerCreate";
  return {
    containerId: reqString(res, "containerId", ctx),
    discarded: reqBoolean(res, "discarded", ctx),
  };
}

export function decodeDeleteContainer(
  res: Record<string, unknown>,
): EngineDeleteContainerResult {
  const ctx = "deleteContainer";
  const mode = reqString(res, "mode", ctx);
  if (mode === "local") {
    return {
      containerId: reqString(res, "containerId", ctx),
      deleted: reqBoolean(res, "deleted", ctx),
      deletedAt: optStringOrNull(res, "deletedAt", ctx),
      mode: "local",
    };
  }
  if (mode === "remote") {
    return {
      mode: "remote",
      syncStatus: decodeSyncStatus(
        asRecord(prop(res, "syncStatus"), `${ctx}.syncStatus`),
      ),
    };
  }
  throw new Error(`Invalid engine ${ctx}: unknown mode '${mode}'`);
}

export function decodePurgeContainer(
  res: Record<string, unknown>,
  ctx: string,
): EnginePurgeContainerResult {
  const mode = reqString(res, "mode", ctx);
  if (mode === "local") {
    return {
      deletedContainerIds: decodeStringArray(
        res,
        "deletedContainerIds",
        `${ctx}.deletedContainerIds`,
      ),
      mode: "local",
      purgedDocumentCount: reqNumber(res, "purgedDocumentCount", ctx),
      rootContainerId: reqString(res, "rootContainerId", ctx),
      unlinkedDocumentCount: reqNumber(res, "unlinkedDocumentCount", ctx),
    };
  }
  if (mode === "remote") {
    return {
      mode: "remote",
      syncStatus: decodeSyncStatus(
        asRecord(prop(res, "syncStatus"), `${ctx}.syncStatus`),
      ),
    };
  }
  throw new Error(`Invalid engine ${ctx}: unknown mode '${mode}'`);
}

export function decodePurgeDocument(
  res: Record<string, unknown>,
): EnginePurgeDocumentResult {
  const ctx = "purgeDocument";
  const mode = reqString(res, "mode", ctx);
  if (mode === "local") {
    return {
      deleted: reqBoolean(res, "deleted", ctx),
      documentId: reqString(res, "documentId", ctx),
      mode: "local",
      purgedAt: reqString(res, "purgedAt", ctx),
      reclaimedBlobStorageKeys: decodeStringArray(
        res,
        "reclaimedBlobStorageKeys",
        `${ctx}.reclaimedBlobStorageKeys`,
      ),
    };
  }
  if (mode === "remote") {
    return {
      mode: "remote",
      syncStatus: decodeSyncStatus(
        asRecord(prop(res, "syncStatus"), `${ctx}.syncStatus`),
      ),
    };
  }
  throw new Error(`Invalid engine ${ctx}: unknown mode '${mode}'`);
}

export function decodeRelinkDocument(
  res: Record<string, unknown>,
): EngineRelinkDocumentResult {
  const ctx = "relinkDocument";
  return {
    changed: reqBoolean(res, "changed", ctx),
    documentId: optStringOrNull(res, "documentId", ctx),
    intentEnqueued: reqBoolean(res, "intentEnqueued", ctx),
    linkedContainerIds: decodeStringArray(
      res,
      "linkedContainerIds",
      `${ctx}.linkedContainerIds`,
    ),
    localId: reqString(res, "localId", ctx),
    primaryContainerId: reqString(res, "primaryContainerId", ctx),
  };
}

export function decodeRestoreDocumentContent(
  res: Record<string, unknown>,
): EngineRestoreDocumentContentResult {
  const ctx = "restoreDocumentContent";
  return {
    calendarChanged: reqBoolean(res, "calendarChanged", ctx),
    changed: reqBoolean(res, "changed", ctx),
    contactChanged: reqBoolean(res, "contactChanged", ctx),
    documentId: optStringOrNull(res, "documentId", ctx),
    localId: reqString(res, "localId", ctx),
    queuedUpdateId: optStringOrNull(res, "queuedUpdateId", ctx),
    versionVector: reqString(res, "versionVector", ctx),
  };
}

export function decodeSeedLocalContinuity(
  res: Record<string, unknown>,
): EngineSeedLocalContinuityResult {
  const ctx = "seedLocalContinuity";
  return {
    attachmentsWritten: reqNumber(res, "attachmentsWritten", ctx),
    contactsContainerId: reqString(res, "contactsContainerId", ctx),
    datasetSha256: reqString(res, "datasetSha256", ctx),
    documentsCreated: reqNumber(res, "documentsCreated", ctx),
    documentsSkippedExisting: reqNumber(res, "documentsSkippedExisting", ctx),
    documentsSkippedPurged: reqNumber(res, "documentsSkippedPurged", ctx),
    fileAdditionsApplied: reqNumber(res, "fileAdditionsApplied", ctx),
    foldersCreated: reqNumber(res, "foldersCreated", ctx),
    foldersExisting: reqNumber(res, "foldersExisting", ctx),
    foldersLeft: reqNumber(res, "foldersLeft", ctx),
    noteAdditionsApplied: reqNumber(res, "noteAdditionsApplied", ctx),
  };
}

export function decodeSeedLocalSyncRefusals(
  res: Record<string, unknown>,
): EngineSeedLocalSyncRefusalsResult {
  const ctx = "seedLocalSyncRefusals";
  const blocked = asRecord(
    prop(res, "blockedContainerCreateIds"),
    `${ctx}.blockedContainerCreateIds`,
  );
  const docs = asRecord(
    prop(res, "documentLocalIds"),
    `${ctx}.documentLocalIds`,
  );
  return {
    blockedContainerCreateIds: {
      foreignParent: reqString(blocked, "foreignParent", ctx),
      pathTooDeep: reqString(blocked, "pathTooDeep", ctx),
    },
    detachedOrganizationId: reqString(res, "detachedOrganizationId", ctx),
    detachedPendingFolderMoveId: reqString(
      res,
      "detachedPendingFolderMoveId",
      ctx,
    ),
    detachedRetainedFolderId: reqString(res, "detachedRetainedFolderId", ctx),
    documentLocalIds: {
      activeOrphan: reqString(docs, "activeOrphan", ctx),
      detachedOrphan: reqString(docs, "detachedOrphan", ctx),
      incomingQuarantined: reqString(docs, "incomingQuarantined", ctx),
      moveAccessDenied: reqString(docs, "moveAccessDenied", ctx),
      moveDestinationDeleted: reqString(docs, "moveDestinationDeleted", ctx),
      movePartiallyApplied: reqString(docs, "movePartiallyApplied", ctx),
      rekeyExhausted: reqString(docs, "rekeyExhausted", ctx),
      remotelyPurged: reqString(docs, "remotelyPurged", ctx),
      requestTooLarge: reqString(docs, "requestTooLarge", ctx),
      twoFactorRequired: reqString(docs, "twoFactorRequired", ctx),
      writeAccessDenied: reqString(docs, "writeAccessDenied", ctx),
    },
    fixtureCount: reqNumber(res, "fixtureCount", ctx),
    noticeId: optStringOrNull(res, "noticeId", ctx),
  };
}

export function decodeSeedVerifyLocal(
  res: Record<string, unknown>,
): EngineSeedVerifyLocalResult {
  const ctx = "seedVerifyLocal";
  return {
    attachmentsVerified: reqNumber(res, "attachmentsVerified", ctx),
    documentsVerified: reqNumber(res, "documentsVerified", ctx),
    foldersVerified: reqNumber(res, "foldersVerified", ctx),
    plaintextBytesVerified: reqNumber(res, "plaintextBytesVerified", ctx),
    verified: reqBoolean(res, "verified", ctx),
  };
}
