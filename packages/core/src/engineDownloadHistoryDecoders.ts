import {
  asArray,
  asRecord,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import type {
  EngineClearRemoteSyncStateResult,
  EngineCompletedDownloadItem,
} from "./engineWorkflowTypes";

export function decodeCompletedDownloads(
  res: Record<string, unknown>,
): ReadonlyArray<EngineCompletedDownloadItem> {
  const ctx = "completedDownload";
  return asArray(prop(res, "items"), "listDownloadHistory").map((entry) => {
    const obj = asRecord(entry, ctx);
    const objectKind = reqString(obj, "objectKind", ctx);
    if (objectKind === "document") {
      return {
        containerId: optStringOrNull(obj, "containerId", ctx),
        documentId: reqString(obj, "documentId", ctx),
        localId: reqString(obj, "localId", ctx),
        objectKind: "document",
        title: optStringOrNull(obj, "title", ctx),
      };
    }
    if (objectKind === "container") {
      return {
        documentId: reqString(obj, "documentId", ctx),
        localId: reqString(obj, "localId", ctx),
        objectKind: "container",
        title: optStringOrNull(obj, "title", ctx),
      };
    }
    if (objectKind === "attachment") {
      return {
        blobId: optStringOrNull(obj, "blobId", ctx),
        containerId: optStringOrNull(obj, "containerId", ctx),
        documentId: reqString(obj, "documentId", ctx),
        fileName: reqString(obj, "fileName", ctx),
        localId: reqString(obj, "localId", ctx),
        objectKind: "attachment",
        slotId: reqString(obj, "slotId", ctx),
        storageKey: reqString(obj, "storageKey", ctx),
        title: optStringOrNull(obj, "title", ctx) ?? "",
      };
    }
    throw new Error(`Invalid completed download objectKind: ${objectKind}`);
  });
}

export function decodeClearDownloadHistory(res: Record<string, unknown>): {
  readonly cleared: boolean;
} {
  return {
    cleared: reqBoolean(res, "cleared", "clearDownloadHistory"),
  };
}

export function decodeClearRemoteSyncState(
  res: Record<string, unknown>,
): EngineClearRemoteSyncStateResult {
  const ctx = "clearRemoteSyncState";
  return {
    clearedContainerCreateIntentCount: reqNumber(
      res,
      "clearedContainerCreateIntentCount",
      ctx,
    ),
    clearedContainerMoveIntentCount: reqNumber(
      res,
      "clearedContainerMoveIntentCount",
      ctx,
    ),
    clearedDocumentMoveIntentCount: reqNumber(
      res,
      "clearedDocumentMoveIntentCount",
      ctx,
    ),
    clearedPrincipalPolicyCount: reqNumber(
      res,
      "clearedPrincipalPolicyCount",
      ctx,
    ),
    clearedSyncCursorCount: reqNumber(res, "clearedSyncCursorCount", ctx),
    queuedAttachmentUploadCount: reqNumber(
      res,
      "queuedAttachmentUploadCount",
      ctx,
    ),
    queuedContainerCreateCount: reqNumber(
      res,
      "queuedContainerCreateCount",
      ctx,
    ),
    queuedDocumentUpdateCount: reqNumber(res, "queuedDocumentUpdateCount", ctx),
    resetContainerCount: reqNumber(res, "resetContainerCount", ctx),
    resetDocumentCount: reqNumber(res, "resetDocumentCount", ctx),
  };
}
