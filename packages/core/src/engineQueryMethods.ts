import {
  decodeBlobsNeedingThumbnails,
  decodeBlobThumbnailRecord,
  decodeBootstrapLocalRoot,
  decodeContactIdentityCandidates,
  decodeDatabaseCharacteristics,
  decodeDismissLocalSyncNotice,
  decodeIdentityAccountBinding,
  decodeListAllDocuments,
  decodeListCalendarSources,
  decodeLocalOrganizations,
  decodePendingWrites,
  decodeQueryCalendarDetailed,
  decodeSearchDocumentsDetailed,
} from "./engineQueryDecoders";
import type { EngineQueryMethods } from "./engineQueryTypes";
import {
  decodeDocumentSummary,
  optStringOrNull,
  prop,
  reqBoolean,
  reqString,
} from "./engineWasmDecoders";

type SyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

type AsyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type Asyncify<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : T[K];
};

function decodeNullableDocSummary(res: Record<string, unknown>) {
  const raw = prop(res, "document");
  return raw === null || raw === undefined ? null : decodeDocumentSummary(raw);
}

function decodeNullableThumbnail(res: Record<string, unknown>) {
  const raw = prop(res, "thumbnail");
  return raw === null || raw === undefined
    ? null
    : decodeBlobThumbnailRecord(raw);
}

function decodeDeleteThumbnail(res: Record<string, unknown>) {
  return {
    deleted: reqBoolean(res, "deleted", "deleteBlobThumbnail"),
    storageKey: reqString(res, "storageKey", "deleteBlobThumbnail"),
  };
}

function createSyncIdentityAndDiagnosticsMethods(callJson: SyncCallJson) {
  return {
    bootstrapLocalRootContainer(
      options?: Parameters<
        EngineQueryMethods["bootstrapLocalRootContainer"]
      >[0],
    ) {
      return decodeBootstrapLocalRoot(
        callJson("bootstrapLocalRootContainer", options ? { ...options } : {}),
      );
    },
    deleteBlobThumbnail(storageKey: string) {
      return decodeDeleteThumbnail(
        callJson("deleteBlobThumbnail", { storageKey }),
      );
    },
    dismissLocalSyncNotice(id: string) {
      return decodeDismissLocalSyncNotice(
        callJson("dismissLocalSyncNotice", { id }),
      );
    },
    getBlobThumbnail(storageKey: string) {
      return decodeNullableThumbnail(
        callJson("getBlobThumbnail", { storageKey }),
      );
    },
    getBoundUserId(identityTrustDomain: string, signingKeyFingerprint: string) {
      return optStringOrNull(
        callJson("getBoundUserId", {
          identityTrustDomain,
          signingKeyFingerprint,
        }),
        "userId",
        "getBoundUserId",
      );
    },
    getDatabaseCharacteristics() {
      return decodeDatabaseCharacteristics(
        callJson("getDatabaseCharacteristics", {}),
      );
    },
    listBlobsNeedingThumbnails(
      options?: Parameters<EngineQueryMethods["listBlobsNeedingThumbnails"]>[0],
    ) {
      return decodeBlobsNeedingThumbnails(
        callJson("listBlobsNeedingThumbnails", options ? { ...options } : {}),
      );
    },
    listLocalOrganizations(requesterUserId?: string) {
      return decodeLocalOrganizations(
        callJson(
          "listLocalOrganizations",
          requesterUserId !== undefined ? { requesterUserId } : {},
        ),
      );
    },
    listPendingWrites(
      options?: Parameters<EngineQueryMethods["listPendingWrites"]>[0],
    ) {
      return decodePendingWrites(
        callJson("listPendingWrites", options ? { ...options } : {}),
      );
    },
    recordBlobThumbnail(
      input: Parameters<EngineQueryMethods["recordBlobThumbnail"]>[0],
    ) {
      return decodeBlobThumbnailRecord(
        callJson("recordBlobThumbnail", { ...input }),
      );
    },
    setIdentityAccountBinding(
      input: Parameters<EngineQueryMethods["setIdentityAccountBinding"]>[0],
    ) {
      return decodeIdentityAccountBinding(
        callJson("setIdentityAccountBinding", { ...input }),
      );
    },
  };
}

function createSyncDocumentAndCalendarMethods(callJson: SyncCallJson) {
  return {
    listAllDocuments(
      options?: Parameters<EngineQueryMethods["listAllDocuments"]>[0],
    ) {
      return decodeListAllDocuments(
        callJson("listAllDocuments", options ? { ...options } : {}),
      );
    },
    listCalendarSources(
      options?: Parameters<EngineQueryMethods["listCalendarSources"]>[0],
    ) {
      return decodeListCalendarSources(
        callJson("listCalendarSources", options ? { ...options } : {}),
      );
    },
    listContactIdentityCandidates(
      options?: Parameters<
        EngineQueryMethods["listContactIdentityCandidates"]
      >[0],
    ) {
      return decodeContactIdentityCandidates(
        callJson(
          "listContactIdentityCandidates",
          options ? { ...options } : {},
        ),
      );
    },
    loadDocumentSummary(
      localId: string,
      options?: Parameters<EngineQueryMethods["loadDocumentSummary"]>[1],
    ) {
      return decodeNullableDocSummary(
        callJson("loadDocumentSummary", {
          localId,
          ...(options?.requireHydrated !== undefined
            ? { requireHydrated: options.requireHydrated }
            : {}),
        }),
      );
    },
    queryCalendarDetailed(
      options: Parameters<EngineQueryMethods["queryCalendarDetailed"]>[0],
    ) {
      return decodeQueryCalendarDetailed(
        callJson("queryCalendar", { ...options }),
      );
    },
    searchDocumentsDetailed(
      options: Parameters<EngineQueryMethods["searchDocumentsDetailed"]>[0],
    ) {
      return decodeSearchDocumentsDetailed(
        callJson("searchDocuments", { ...options }),
      );
    },
  };
}

export function createEngineQueryMethods(
  callJson: SyncCallJson,
): EngineQueryMethods {
  return {
    ...createSyncIdentityAndDiagnosticsMethods(callJson),
    ...createSyncDocumentAndCalendarMethods(callJson),
  };
}

function createAsyncIdentityAndDiagnosticsMethods(callJson: AsyncCallJson) {
  return {
    async bootstrapLocalRootContainer(
      options?: Parameters<
        EngineQueryMethods["bootstrapLocalRootContainer"]
      >[0],
    ) {
      return decodeBootstrapLocalRoot(
        await callJson(
          "bootstrapLocalRootContainer",
          options ? { ...options } : {},
        ),
      );
    },
    async deleteBlobThumbnail(storageKey: string) {
      return decodeDeleteThumbnail(
        await callJson("deleteBlobThumbnail", { storageKey }),
      );
    },
    async dismissLocalSyncNotice(id: string) {
      return decodeDismissLocalSyncNotice(
        await callJson("dismissLocalSyncNotice", { id }),
      );
    },
    async getBlobThumbnail(storageKey: string) {
      return decodeNullableThumbnail(
        await callJson("getBlobThumbnail", { storageKey }),
      );
    },
    async getBoundUserId(
      identityTrustDomain: string,
      signingKeyFingerprint: string,
    ) {
      return optStringOrNull(
        await callJson("getBoundUserId", {
          identityTrustDomain,
          signingKeyFingerprint,
        }),
        "userId",
        "getBoundUserId",
      );
    },
    async getDatabaseCharacteristics() {
      return decodeDatabaseCharacteristics(
        await callJson("getDatabaseCharacteristics", {}),
      );
    },
    async listBlobsNeedingThumbnails(
      options?: Parameters<EngineQueryMethods["listBlobsNeedingThumbnails"]>[0],
    ) {
      return decodeBlobsNeedingThumbnails(
        await callJson(
          "listBlobsNeedingThumbnails",
          options ? { ...options } : {},
        ),
      );
    },
    async listLocalOrganizations(requesterUserId?: string) {
      return decodeLocalOrganizations(
        await callJson(
          "listLocalOrganizations",
          requesterUserId !== undefined ? { requesterUserId } : {},
        ),
      );
    },
    async listPendingWrites(
      options?: Parameters<EngineQueryMethods["listPendingWrites"]>[0],
    ) {
      return decodePendingWrites(
        await callJson("listPendingWrites", options ? { ...options } : {}),
      );
    },
    async recordBlobThumbnail(
      input: Parameters<EngineQueryMethods["recordBlobThumbnail"]>[0],
    ) {
      return decodeBlobThumbnailRecord(
        await callJson("recordBlobThumbnail", { ...input }),
      );
    },
    async setIdentityAccountBinding(
      input: Parameters<EngineQueryMethods["setIdentityAccountBinding"]>[0],
    ) {
      return decodeIdentityAccountBinding(
        await callJson("setIdentityAccountBinding", { ...input }),
      );
    },
  };
}

function createAsyncDocumentAndCalendarMethods(callJson: AsyncCallJson) {
  return {
    async listAllDocuments(
      options?: Parameters<EngineQueryMethods["listAllDocuments"]>[0],
    ) {
      return decodeListAllDocuments(
        await callJson("listAllDocuments", options ? { ...options } : {}),
      );
    },
    async listCalendarSources(
      options?: Parameters<EngineQueryMethods["listCalendarSources"]>[0],
    ) {
      return decodeListCalendarSources(
        await callJson("listCalendarSources", options ? { ...options } : {}),
      );
    },
    async listContactIdentityCandidates(
      options?: Parameters<
        EngineQueryMethods["listContactIdentityCandidates"]
      >[0],
    ) {
      return decodeContactIdentityCandidates(
        await callJson(
          "listContactIdentityCandidates",
          options ? { ...options } : {},
        ),
      );
    },
    async loadDocumentSummary(
      localId: string,
      options?: Parameters<EngineQueryMethods["loadDocumentSummary"]>[1],
    ) {
      return decodeNullableDocSummary(
        await callJson("loadDocumentSummary", {
          localId,
          ...(options?.requireHydrated !== undefined
            ? { requireHydrated: options.requireHydrated }
            : {}),
        }),
      );
    },
    async queryCalendarDetailed(
      options: Parameters<EngineQueryMethods["queryCalendarDetailed"]>[0],
    ) {
      return decodeQueryCalendarDetailed(
        await callJson("queryCalendar", { ...options }),
      );
    },
    async searchDocumentsDetailed(
      options: Parameters<EngineQueryMethods["searchDocumentsDetailed"]>[0],
    ) {
      return decodeSearchDocumentsDetailed(
        await callJson("searchDocuments", { ...options }),
      );
    },
  };
}

export function createAsyncQueryMethods(
  callJson: AsyncCallJson,
): Asyncify<EngineQueryMethods> {
  return {
    ...createAsyncIdentityAndDiagnosticsMethods(callJson),
    ...createAsyncDocumentAndCalendarMethods(callJson),
  };
}
