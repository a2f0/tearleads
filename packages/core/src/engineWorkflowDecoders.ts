import { decodeBlameReport } from "./engineSessionDecoders";
import { decodeBase64 } from "./engineWasmCodec";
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
  EngineWasmRemoteWorkflowKind,
  EngineWasmSyncWorkflowResult,
} from "./engineWasmSyncTypes";
import type {
  EngineAuthoredPrincipalMutation,
  EngineBackupStreamAbortResult,
  EngineBackupStreamAppendChunkResult,
  EngineBackupStreamBeginExportResult,
  EngineBackupStreamBeginRestoreResult,
  EngineBackupStreamFinishExportResult,
  EngineBackupStreamReadChunkResult,
  EngineBlobInfoDocumentReference,
  EngineBlobInfoItem,
  EngineBlobInfoListResult,
  EngineDiscardRecoveryFolderResult,
  EngineInspectDocumentBlameResult,
  EngineOrgDeviceDataUsageResult,
  EngineOrgDeviceDocumentUsageBreakdown,
  EnginePendingDownloadItem,
  EnginePolicyJournalStatusResult,
  EngineProjectionContainerNode,
  EngineRecoveryFolderSummary,
  EngineRemoteWorkflowClaimResult,
  EngineSetContainerPrimaryDocumentResult,
} from "./engineWorkflowTypes";

export function decodeBeginBackupExport(
  res: Record<string, unknown>,
): EngineBackupStreamBeginExportResult {
  const ctx = "beginBackupExport";
  return {
    blobBytes: reqNumber(res, "blobBytes", ctx),
    blobCount: reqNumber(res, "blobCount", ctx),
    chunkCount: reqNumber(res, "chunkCount", ctx),
    chunkSizeBytes: reqNumber(res, "chunkSizeBytes", ctx),
    fileName: reqString(res, "fileName", ctx),
    rowCount: reqNumber(res, "rowCount", ctx),
    sessionId: reqString(res, "sessionId", ctx),
    tableCount: reqNumber(res, "tableCount", ctx),
    totalBytes: reqNumber(res, "totalBytes", ctx),
  };
}

export function decodeReadBackupExportChunk(
  res: Record<string, unknown>,
): EngineBackupStreamReadChunkResult {
  const ctx = "readBackupExportChunk";
  const dataB64 = prop(res, "dataBase64");
  if (typeof dataB64 !== "string") {
    throw new Error(`Invalid engine ${ctx}: 'dataBase64' must be string`);
  }
  const bytes =
    dataB64.length === 0 ? new Uint8Array(0) : decodeBase64(dataB64);
  return {
    byteLength: reqNumber(res, "byteLength", ctx),
    bytes,
    bytesRead: reqNumber(res, "bytesRead", ctx),
    chunkIndex: reqNumber(res, "chunkIndex", ctx),
    done: reqBoolean(res, "done", ctx),
    sessionId: reqString(res, "sessionId", ctx),
    totalBytes: reqNumber(res, "totalBytes", ctx),
  };
}

export function decodeFinishBackupExport(
  res: Record<string, unknown>,
): EngineBackupStreamFinishExportResult {
  const ctx = "finishBackupExport";
  return {
    bytesRead: reqNumber(res, "bytesRead", ctx),
    completed: reqBoolean(res, "completed", ctx),
    fileName: reqString(res, "fileName", ctx),
    sessionId: reqString(res, "sessionId", ctx),
    totalBytes: reqNumber(res, "totalBytes", ctx),
  };
}

export function decodeBeginBackupRestore(
  res: Record<string, unknown>,
): EngineBackupStreamBeginRestoreResult {
  return { sessionId: reqString(res, "sessionId", "beginBackupRestore") };
}

export function decodeAppendBackupRestoreChunk(
  res: Record<string, unknown>,
): EngineBackupStreamAppendChunkResult {
  const ctx = "appendBackupRestoreChunk";
  return {
    byteLength: reqNumber(res, "byteLength", ctx),
    chunkIndex: reqNumber(res, "chunkIndex", ctx),
    sessionId: reqString(res, "sessionId", ctx),
    totalBytesReceived: reqNumber(res, "totalBytesReceived", ctx),
  };
}

export function decodeAbortBackupSession(
  res: Record<string, unknown>,
): EngineBackupStreamAbortResult {
  const ctx = "abortBackupSession";
  return {
    aborted: reqBoolean(res, "aborted", ctx),
    sessionId: reqString(res, "sessionId", ctx),
  };
}

export function decodeProjectionContainerNode(
  raw: unknown,
): EngineProjectionContainerNode {
  const ctx = "projectionContainerNode";
  const obj = asRecord(raw, ctx);
  return {
    effectiveAccessLevel: reqString(obj, "effectiveAccessLevel", ctx),
    icon: optStringOrNull(obj, "icon", ctx),
    id: reqString(obj, "id", ctx),
    metadataDocumentId: optStringOrNull(obj, "metadataDocumentId", ctx),
    metadataReady: reqBoolean(obj, "metadataReady", ctx),
    name: optStringOrNull(obj, "name", ctx),
    organizationId: reqString(obj, "organizationId", ctx),
    parentId: optStringOrNull(obj, "parentId", ctx),
    primaryDocumentId: optStringOrNull(obj, "primaryDocumentId", ctx),
    rootLaneMember: reqBoolean(obj, "rootLaneMember", ctx),
    systemSlot: optStringOrNull(obj, "systemSlot", ctx),
  };
}

export function decodeSetContainerPrimaryDocument(
  res: Record<string, unknown>,
): EngineSetContainerPrimaryDocumentResult {
  return {
    container: decodeProjectionContainerNode(prop(res, "container")),
  };
}

export function decodeRecoveryFolders(
  res: Record<string, unknown>,
): ReadonlyArray<EngineRecoveryFolderSummary> {
  const ctx = "recoveryFolder";
  return asArray(prop(res, "recoveryFolders"), "listRecoveryFolders").map(
    (entry) => {
      const obj = asRecord(entry, ctx);
      return {
        containerId: reqString(obj, "containerId", ctx),
        hasStructuralIntent: reqBoolean(obj, "hasStructuralIntent", ctx),
        icon: optStringOrNull(obj, "icon", ctx),
        name: optStringOrNull(obj, "name", ctx),
        organizationId: reqString(obj, "organizationId", ctx),
        pendingUpdateCount: reqNumber(obj, "pendingUpdateCount", ctx),
        primaryDocumentId: optStringOrNull(obj, "primaryDocumentId", ctx),
        revision: reqString(obj, "revision", ctx),
      };
    },
  );
}

export function decodeDiscardRecoveryFolder(
  res: Record<string, unknown>,
): EngineDiscardRecoveryFolderResult {
  const ctx = "discardRecoveryFolder";
  return {
    containerId: reqString(res, "containerId", ctx),
    discarded: reqBoolean(res, "discarded", ctx),
  };
}

export function decodePendingDownloads(
  res: Record<string, unknown>,
): ReadonlyArray<EnginePendingDownloadItem> {
  const ctx = "pendingDownload";
  return asArray(prop(res, "items"), "listPendingDownloads").map((entry) => {
    const obj = asRecord(entry, ctx);
    const kind = reqString(obj, "kind", ctx);
    if (kind === "content") {
      const objectKind = reqString(obj, "objectKind", ctx);
      if (objectKind !== "document" && objectKind !== "container") {
        throw new Error(`Invalid pending download objectKind: ${objectKind}`);
      }
      const reason = reqString(obj, "reason", ctx);
      if (reason !== "initial" && reason !== "continuation") {
        throw new Error(`Invalid pending download reason: ${reason}`);
      }
      return {
        documentId: reqString(obj, "documentId", ctx),
        kind: "content",
        lastError: optStringOrNull(obj, "lastError", ctx),
        localId: reqString(obj, "localId", ctx),
        objectKind,
        reason,
        title: optStringOrNull(obj, "title", ctx),
      };
    }
    if (kind === "attachment") {
      return {
        documentId: reqString(obj, "documentId", ctx),
        fileName: reqString(obj, "fileName", ctx),
        kind: "attachment",
        lastError: optStringOrNull(obj, "lastError", ctx),
        localId: reqString(obj, "localId", ctx),
        slotId: reqString(obj, "slotId", ctx),
        title: optStringOrNull(obj, "title", ctx),
      };
    }
    throw new Error(`Invalid pending download kind: ${kind}`);
  });
}

export function decodeBlobInfoList(
  res: Record<string, unknown>,
): EngineBlobInfoListResult {
  const ctx = "listBlobInfo";
  const rows: EngineBlobInfoItem[] = asArray(prop(res, "rows"), ctx).map(
    (entry) => {
      const obj = asRecord(entry, `${ctx}.row`);
      const references: EngineBlobInfoDocumentReference[] = asArray(
        prop(obj, "references"),
        `${ctx}.references`,
      ).map((refEntry) => {
        const ref = asRecord(refEntry, `${ctx}.ref`);
        const kind = reqString(ref, "attachmentKind", `${ctx}.ref`);
        return {
          attachmentKind: kind === "pending" ? "pending" : "local",
          blobId: optStringOrNull(ref, "blobId", `${ctx}.ref`),
          byteLength: reqNumber(ref, "byteLength", `${ctx}.ref`),
          containerId: optStringOrNull(ref, "containerId", `${ctx}.ref`),
          createdAt: optStringOrNull(ref, "createdAt", `${ctx}.ref`),
          documentIcon: optStringOrNull(ref, "documentIcon", `${ctx}.ref`),
          documentId: optStringOrNull(ref, "documentId", `${ctx}.ref`),
          documentKind: optStringOrNull(ref, "documentKind", `${ctx}.ref`),
          documentTitle: optStringOrNull(ref, "documentTitle", `${ctx}.ref`),
          localId: reqString(ref, "localId", `${ctx}.ref`),
          mimeType: optStringOrNull(ref, "mimeType", `${ctx}.ref`),
          name: optStringOrNull(ref, "name", `${ctx}.ref`),
          slotId: reqString(ref, "slotId", `${ctx}.ref`),
          storageKey: reqString(ref, "storageKey", `${ctx}.ref`),
          updatedAt: optStringOrNull(ref, "updatedAt", `${ctx}.ref`),
        };
      });
      return {
        blobId: optStringOrNull(obj, "blobId", `${ctx}.row`),
        byteLength: reqNumber(obj, "byteLength", `${ctx}.row`),
        createdAt: optStringOrNull(obj, "createdAt", `${ctx}.row`),
        documentCount: reqNumber(obj, "documentCount", `${ctx}.row`),
        key: reqString(obj, "key", `${ctx}.row`),
        mimeType: optStringOrNull(obj, "mimeType", `${ctx}.row`),
        name: optStringOrNull(obj, "name", `${ctx}.row`),
        organizationId: optStringOrNull(obj, "organizationId", `${ctx}.row`),
        referenceCount: reqNumber(obj, "referenceCount", `${ctx}.row`),
        references,
        storageKey: reqString(obj, "storageKey", `${ctx}.row`),
        updatedAt: optStringOrNull(obj, "updatedAt", `${ctx}.row`),
      };
    },
  );
  return {
    rows,
    totalCount: reqNumber(res, "totalCount", ctx),
  };
}

export function decodeInspectDocumentBlame(
  res: Record<string, unknown>,
): EngineInspectDocumentBlameResult {
  const ctx = "inspectDocumentBlame";
  return {
    blame: decodeBlameReport(prop(res, "blame")),
    localId: reqString(res, "localId", ctx),
    stopCount: reqNumber(res, "stopCount", ctx),
    stopIndex: reqNumber(res, "stopIndex", ctx),
  };
}

function decodeDeviceUsageCategory(
  raw: string,
): EngineOrgDeviceDocumentUsageBreakdown["category"] {
  if (
    raw === "containerMetadata" ||
    raw === "rosterProfiles" ||
    raw === "organizationMetadata" ||
    raw === "user"
  ) {
    return raw;
  }
  throw new Error(`Invalid org device usage category: ${raw}`);
}

export function decodeOrgDeviceDataUsage(
  res: Record<string, unknown>,
): EngineOrgDeviceDataUsageResult {
  const ctx = "measureOrgDeviceDataUsage";
  const docs = asRecord(prop(res, "documents"), `${ctx}.documents`);
  const blobs = asRecord(prop(res, "blobs"), `${ctx}.blobs`);
  const breakdown = asArray(prop(docs, "breakdown"), `${ctx}.breakdown`).map(
    (item) => {
      const obj = asRecord(item, `${ctx}.breakdown[]`);
      return {
        byteLength: reqNumber(obj, "byteLength", ctx),
        category: decodeDeviceUsageCategory(reqString(obj, "category", ctx)),
        documentCount: reqNumber(obj, "documentCount", ctx),
      };
    },
  );
  return {
    blobs: {
      blobCount: reqNumber(blobs, "blobCount", ctx),
      byteLength: reqNumber(blobs, "byteLength", ctx),
    },
    documents: {
      breakdown,
      byteLength: reqNumber(docs, "byteLength", ctx),
      documentCount: reqNumber(docs, "documentCount", ctx),
    },
    organizationId: reqString(res, "organizationId", ctx),
    totalByteLength: reqNumber(res, "totalByteLength", ctx),
  };
}

function decodeAuthoredMutation(raw: unknown): EngineAuthoredPrincipalMutation {
  const ctx = "authoredPrincipalMutation";
  const obj = asRecord(raw, ctx);
  const kind = reqString(obj, "kind", ctx);
  if (
    kind !== "compound" &&
    kind !== "group-create" &&
    kind !== "group-delete"
  ) {
    throw new Error(`Invalid authored principal mutation kind: ${kind}`);
  }
  return {
    groupId: reqString(obj, "groupId", ctx),
    kind,
    request: asRecord(prop(obj, "request"), `${ctx}.request`),
  };
}

export function decodeUnwrapContainerKeks(res: Record<string, unknown>): {
  readonly keysByEpochId: Readonly<Record<string, string>>;
} {
  const raw = asRecord(
    prop(res, "keysByEpochId"),
    "unwrapContainerKeks.keysByEpochId",
  );
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new Error(
        `Invalid unwrapContainerKeks value for epoch '${key}': expected string`,
      );
    }
    out[key] = value;
  }
  return { keysByEpochId: out };
}

export function decodePolicyJournalStatus(
  res: Record<string, unknown>,
): EnginePolicyJournalStatusResult {
  const ctx = "getPolicyJournalStatus";
  const status = reqString(res, "status", ctx);
  if (status === "empty") {
    return { status: "empty" };
  }
  if (status === "pending") {
    return {
      mutation: decodeAuthoredMutation(prop(res, "mutation")),
      status: "pending",
    };
  }
  if (status === "unreadable") {
    const reason = reqString(res, "reason", ctx);
    if (reason !== "authentication" && reason !== "format") {
      throw new Error(`Invalid unreadable policy journal reason: ${reason}`);
    }
    return {
      reason,
      recordId: reqString(res, "recordId", ctx),
      status: "unreadable",
    };
  }
  throw new Error(`Invalid policy journal status: ${status}`);
}

export function isRemoteWorkflowKind(
  kind: string,
): kind is EngineWasmRemoteWorkflowKind {
  return (
    kind === "remoteContainerMutation" ||
    kind === "remoteAuthWorkflow" ||
    kind === "remoteOrgWorkflow" ||
    kind === "remoteRootAdmin" ||
    kind === "containerDeletePurge"
  );
}

export function decodeRemoteWorkflowResult(
  rec: Record<string, unknown>,
  kind: EngineWasmRemoteWorkflowKind,
  ok: boolean,
): EngineWasmSyncWorkflowResult {
  const operation = reqString(rec, "operation", kind);
  const rawReqId = prop(rec, "requestId");
  const requestId =
    rawReqId === null || rawReqId === undefined
      ? null
      : reqNumber(rec, "requestId", kind);
  if (ok) {
    const rawSensitive = prop(rec, "sensitiveResultAvailable");
    const sensitiveResultAvailable = rawSensitive === true ? true : undefined;
    return {
      data: asRecord(prop(rec, "data"), `${kind}.data`),
      kind,
      ok: true,
      operation,
      requestId,
      ...(sensitiveResultAvailable ? { sensitiveResultAvailable } : {}),
    };
  }
  const rawStatus = prop(rec, "status");
  const status =
    rawStatus === null || rawStatus === undefined
      ? null
      : reqNumber(rec, "status", kind);
  const errorCode = optStringOrNull(rec, "errorCode", kind);
  const rawCommitted = prop(rec, "serverMayHaveCommitted");
  const serverMayHaveCommitted =
    typeof rawCommitted === "boolean" ? rawCommitted : undefined;
  return {
    error: reqString(rec, "error", kind),
    ...(errorCode !== null ? { errorCode } : {}),
    kind,
    ok: false,
    operation,
    requestId,
    ...(serverMayHaveCommitted !== undefined ? { serverMayHaveCommitted } : {}),
    ...(status !== null ? { status } : {}),
  };
}

export function decodeTakeRemoteWorkflowResult(
  res: Record<string, unknown>,
): EngineRemoteWorkflowClaimResult {
  const ctx = "takeRemoteWorkflowResult";
  const found = reqBoolean(res, "found", ctx);
  const workflowId = reqNumber(res, "workflowId", ctx);
  if (!found) {
    return { found: false, workflowId };
  }
  const kind = reqString(res, "kind", ctx);
  if (!isRemoteWorkflowKind(kind)) {
    throw new Error(`Invalid takeRemoteWorkflowResult kind: ${kind}`);
  }
  return {
    data: asRecord(prop(res, "data"), `${ctx}.data`),
    found: true,
    kind,
    operation: reqString(res, "operation", ctx),
    workflowId,
  };
}
