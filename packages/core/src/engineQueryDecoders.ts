import { decodeIntents } from "./engineCommandDecoders";
import type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineBootstrapLocalRootResult,
  EngineCalendarSourceSummary,
  EngineContactIdentityCandidate,
  EngineDatabaseCharacteristicsResult,
  EngineDismissLocalSyncNoticeResult,
  EngineIdentityAccountBindingResult,
  EngineListAllDocumentsResult,
  EngineListCalendarSourcesResult,
  EngineLocalOrganizationSummary,
  EnginePendingWritesResult,
  EngineQueryCalendarDetailedResult,
  EngineSearchDocumentsDetailedResult,
  EngineSearchResultItem,
} from "./engineQueryTypes";
import {
  asArray,
  asRecord,
  decodeCalendarItems,
  decodeDocumentSummary,
  decodeDocuments,
  decodeStringArray,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";

function optNumberOrNull(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number | null {
  const val = obj[key];
  if (val === null || val === undefined) return null;
  if (typeof val !== "number") {
    throw new Error(
      `Invalid engine-wasm ${label}: '${key}' must be number or null`,
    );
  }
  return val;
}

export function decodeBootstrapLocalRoot(
  res: Record<string, unknown>,
): EngineBootstrapLocalRootResult {
  return {
    containerId: reqString(res, "containerId", "bootstrapLocalRootContainer"),
    created: reqBoolean(res, "created", "bootstrapLocalRootContainer"),
  };
}

export function decodeIdentityAccountBinding(
  res: Record<string, unknown>,
): EngineIdentityAccountBindingResult {
  const prov = reqString(res, "provenance", "setIdentityAccountBinding");
  if (prov !== "observed" && prov !== "link" && prov !== "self") {
    throw new Error(`Invalid identity pin provenance: ${prov}`);
  }
  return {
    encapsulationKeyFingerprint: reqString(
      res,
      "encapsulationKeyFingerprint",
      "setIdentityAccountBinding",
    ),
    firstSeenAt: reqString(res, "firstSeenAt", "setIdentityAccountBinding"),
    identityTrustDomain: reqString(
      res,
      "identityTrustDomain",
      "setIdentityAccountBinding",
    ),
    provenance: prov,
    signingKeyFingerprint: reqString(
      res,
      "signingKeyFingerprint",
      "setIdentityAccountBinding",
    ),
    userId: reqString(res, "userId", "setIdentityAccountBinding"),
  };
}

export function decodeDatabaseCharacteristics(
  res: Record<string, unknown>,
): EngineDatabaseCharacteristicsResult {
  const tables = asArray(
    prop(res, "tables"),
    "getDatabaseCharacteristics.tables",
  ).map((raw) => {
    const t = asRecord(raw, "dbTableCharacteristic");
    return {
      name: reqString(t, "name", "dbTableCharacteristic"),
      rowCount: reqNumber(t, "rowCount", "dbTableCharacteristic"),
    };
  });
  return {
    tableCount: reqNumber(res, "tableCount", "getDatabaseCharacteristics"),
    tables,
    totalRowCount: reqNumber(
      res,
      "totalRowCount",
      "getDatabaseCharacteristics",
    ),
  };
}

export function decodeLocalOrganizations(
  res: Record<string, unknown>,
): ReadonlyArray<EngineLocalOrganizationSummary> {
  return asArray(
    prop(res, "organizations"),
    "listLocalOrganizations.organizations",
  ).map((raw) => {
    const o = asRecord(raw, "localOrganization");
    return {
      appliedCursor: optStringOrNull(o, "appliedCursor", "localOrganization"),
      containerCount: reqNumber(o, "containerCount", "localOrganization"),
      memberGroupId: optStringOrNull(o, "memberGroupId", "localOrganization"),
      organizationId: reqString(o, "organizationId", "localOrganization"),
      organizationKeyEpoch: optNumberOrNull(
        o,
        "organizationKeyEpoch",
        "localOrganization",
      ),
      organizationMemberCount: optNumberOrNull(
        o,
        "organizationMemberCount",
        "localOrganization",
      ),
      organizationStateVersion: optNumberOrNull(
        o,
        "organizationStateVersion",
        "localOrganization",
      ),
      paused: reqBoolean(o, "paused", "localOrganization"),
      profileDocumentId: optStringOrNull(
        o,
        "profileDocumentId",
        "localOrganization",
      ),
      updatedAt: optStringOrNull(o, "updatedAt", "localOrganization"),
    };
  });
}

export function decodeListAllDocuments(
  res: Record<string, unknown>,
): EngineListAllDocumentsResult {
  return {
    documents: decodeDocuments(res),
    totalCount: reqNumber(res, "totalCount", "listAllDocuments"),
  };
}

function decodeSearchResultItem(raw: unknown): EngineSearchResultItem {
  const obj = asRecord(raw, "searchResultItem");
  const kind = reqString(obj, "itemKind", "searchResultItem");
  if (kind === "container") {
    return {
      icon: optStringOrNull(obj, "icon", "searchContainerItem"),
      id: reqString(obj, "id", "searchContainerItem"),
      itemKind: "container",
      organizationId: reqString(obj, "organizationId", "searchContainerItem"),
      parentId: optStringOrNull(obj, "parentId", "searchContainerItem"),
      title: reqString(obj, "title", "searchContainerItem"),
      updatedAt: reqString(obj, "updatedAt", "searchContainerItem"),
    };
  }
  if (kind === "document") {
    return {
      ...decodeDocumentSummary(obj),
      itemKind: "document",
    };
  }
  throw new Error(`Invalid engine-wasm search itemKind: ${kind}`);
}

export function decodeSearchDocumentsDetailed(
  res: Record<string, unknown>,
): EngineSearchDocumentsDetailedResult {
  return {
    items: asArray(prop(res, "items"), "searchDocuments.items").map(
      decodeSearchResultItem,
    ),
    localIds: decodeStringArray(res, "localIds", "searchDocuments.localIds"),
    totalCount: reqNumber(res, "totalCount", "searchDocuments"),
    unhydratedDocumentCount: reqNumber(
      res,
      "unhydratedDocumentCount",
      "searchDocuments",
    ),
  };
}

function decodeCalendarSource(raw: unknown): EngineCalendarSourceSummary {
  const s = asRecord(raw, "calendarSource");
  return {
    canWrite: reqBoolean(s, "canWrite", "calendarSource"),
    color: optStringOrNull(s, "color", "calendarSource"),
    containerId: optStringOrNull(s, "containerId", "calendarSource"),
    containerName: reqString(s, "containerName", "calendarSource"),
    description: optStringOrNull(s, "description", "calendarSource"),
    documentId: optStringOrNull(s, "documentId", "calendarSource"),
    linkedContainerCount: reqNumber(
      s,
      "linkedContainerCount",
      "calendarSource",
    ),
    localId: reqString(s, "localId", "calendarSource"),
    organizationId: reqString(s, "organizationId", "calendarSource"),
    timeZone: optStringOrNull(s, "timeZone", "calendarSource"),
    title: reqString(s, "title", "calendarSource"),
    updatedAt: reqString(s, "updatedAt", "calendarSource"),
  };
}

export function decodeListCalendarSources(
  res: Record<string, unknown>,
): EngineListCalendarSourcesResult {
  return {
    sources: asArray(prop(res, "sources"), "listCalendarSources.sources").map(
      decodeCalendarSource,
    ),
    unhydratedDocumentCount: reqNumber(
      res,
      "unhydratedDocumentCount",
      "listCalendarSources",
    ),
  };
}

export function decodeQueryCalendarDetailed(
  res: Record<string, unknown>,
): EngineQueryCalendarDetailedResult {
  return {
    items: decodeCalendarItems(res),
    sources: asArray(prop(res, "sources"), "queryCalendar.sources").map(
      decodeCalendarSource,
    ),
    unhydratedDocumentCount: reqNumber(
      res,
      "unhydratedDocumentCount",
      "queryCalendar",
    ),
  };
}

export function decodePendingWrites(
  res: Record<string, unknown>,
): EnginePendingWritesResult {
  const queuedUpdates = asArray(
    prop(res, "queuedUpdates"),
    "listPendingWrites.queuedUpdates",
  ).map((raw) => {
    const u = asRecord(raw, "pendingQueuedUpdate");
    return {
      appKind: reqString(u, "appKind", "pendingQueuedUpdate"),
      containerId: optStringOrNull(u, "containerId", "pendingQueuedUpdate"),
      documentId: optStringOrNull(u, "documentId", "pendingQueuedUpdate"),
      documentKind: optStringOrNull(u, "documentKind", "pendingQueuedUpdate"),
      localId: reqString(u, "localId", "pendingQueuedUpdate"),
      newestCreatedAt: optStringOrNull(
        u,
        "newestCreatedAt",
        "pendingQueuedUpdate",
      ),
      oldestCreatedAt: optStringOrNull(
        u,
        "oldestCreatedAt",
        "pendingQueuedUpdate",
      ),
      syncFailureCode: optStringOrNull(
        u,
        "syncFailureCode",
        "pendingQueuedUpdate",
      ),
      syncFailureMessage: optStringOrNull(
        u,
        "syncFailureMessage",
        "pendingQueuedUpdate",
      ),
      title: optStringOrNull(u, "title", "pendingQueuedUpdate"),
      updateCount: reqNumber(u, "updateCount", "pendingQueuedUpdate"),
    };
  });
  const pendingAttachments = asArray(
    prop(res, "pendingAttachments"),
    "listPendingWrites.pendingAttachments",
  ).map((raw) => {
    const a = asRecord(raw, "pendingAttachment");
    return {
      byteLength: reqNumber(a, "byteLength", "pendingAttachment"),
      containerId: optStringOrNull(a, "containerId", "pendingAttachment"),
      createdAt: reqString(a, "createdAt", "pendingAttachment"),
      documentId: optStringOrNull(a, "documentId", "pendingAttachment"),
      localId: reqString(a, "localId", "pendingAttachment"),
      mimeType: optStringOrNull(a, "mimeType", "pendingAttachment"),
      name: reqString(a, "name", "pendingAttachment"),
      requeued: reqBoolean(a, "requeued", "pendingAttachment"),
      slotId: reqString(a, "slotId", "pendingAttachment"),
      title: optStringOrNull(a, "title", "pendingAttachment"),
    };
  });
  return {
    localIntents: decodeIntents({ intents: prop(res, "localIntents") }),
    orphanedDocumentCount: reqNumber(
      res,
      "orphanedDocumentCount",
      "listPendingWrites",
    ),
    orphanedDocumentIds: decodeStringArray(
      res,
      "orphanedDocumentIds",
      "listPendingWrites.orphanedDocumentIds",
    ),
    pendingAttachments,
    queuedUpdates,
    retainedRecoveryFolderCount: reqNumber(
      res,
      "retainedRecoveryFolderCount",
      "listPendingWrites",
    ),
    retainedRecoveryFolderIds: decodeStringArray(
      res,
      "retainedRecoveryFolderIds",
      "listPendingWrites.retainedRecoveryFolderIds",
    ),
    totalCount: reqNumber(res, "totalCount", "listPendingWrites"),
  };
}

export function decodeDismissLocalSyncNotice(
  res: Record<string, unknown>,
): EngineDismissLocalSyncNoticeResult {
  return {
    dismissed: reqBoolean(res, "dismissed", "dismissLocalSyncNotice"),
    id: reqString(res, "id", "dismissLocalSyncNotice"),
  };
}

export function decodeBlobThumbnailRecord(
  raw: unknown,
): EngineBlobThumbnailRecord {
  const t = asRecord(raw, "blobThumbnail");
  const rawStatus = reqString(t, "status", "blobThumbnail");
  if (rawStatus !== "ready" && rawStatus !== "unrenderable") {
    throw new Error(`Invalid blob thumbnail status: ${rawStatus}`);
  }
  const status: EngineBlobThumbnailStatus = rawStatus;
  return {
    mimeType: optStringOrNull(t, "mimeType", "blobThumbnail"),
    status,
    storageKey: reqString(t, "storageKey", "blobThumbnail"),
  };
}

export function decodeBlobsNeedingThumbnails(
  res: Record<string, unknown>,
): EngineBlobsNeedingThumbnailsResult {
  const candidates = asArray(
    prop(res, "candidates"),
    "listBlobsNeedingThumbnails.candidates",
  ).map((raw) => {
    const c = asRecord(raw, "thumbnailCandidate");
    return {
      mimeType: reqString(c, "mimeType", "thumbnailCandidate"),
      storageKey: reqString(c, "storageKey", "thumbnailCandidate"),
    };
  });
  return {
    candidates,
    totalCount: reqNumber(res, "totalCount", "listBlobsNeedingThumbnails"),
  };
}

export function decodeContactIdentityCandidates(
  res: Record<string, unknown>,
): ReadonlyArray<EngineContactIdentityCandidate> {
  return asArray(
    prop(res, "candidates"),
    "listContactIdentityCandidates.candidates",
  ).map((raw) => {
    const c = asRecord(raw, "contactIdentityCandidate");
    return {
      containerId: optStringOrNull(
        c,
        "containerId",
        "contactIdentityCandidate",
      ),
      documentId: optStringOrNull(c, "documentId", "contactIdentityCandidate"),
      encapsulationPublicKey: optStringOrNull(
        c,
        "encapsulationPublicKey",
        "contactIdentityCandidate",
      ),
      firstName: optStringOrNull(c, "firstName", "contactIdentityCandidate"),
      isSelf: reqBoolean(c, "isSelf", "contactIdentityCandidate"),
      lastName: optStringOrNull(c, "lastName", "contactIdentityCandidate"),
      localId: reqString(c, "localId", "contactIdentityCandidate"),
      nickname: optStringOrNull(c, "nickname", "contactIdentityCandidate"),
      recoveryDocumentId: optStringOrNull(
        c,
        "recoveryDocumentId",
        "contactIdentityCandidate",
      ),
      updatedAt: optStringOrNull(c, "updatedAt", "contactIdentityCandidate"),
      userId: optStringOrNull(c, "userId", "contactIdentityCandidate"),
    };
  });
}
