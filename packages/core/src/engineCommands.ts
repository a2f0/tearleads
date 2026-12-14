import {
  decodeContacts,
  decodeEnrollment,
  decodeHistoryItems,
  decodeIncidents,
  decodeIntents,
  decodeNotices,
  decodeOrgReadModel,
  decodeOrgSyncPauses,
  decodeRecordedIncident,
} from "./engineCommandDecoders";
import type {
  EngineContainerTombstoneResult,
  EngineDomainMethods,
  EngineRecordSecurityIncidentInput,
} from "./engineCommandTypes";
import { createEngineMutationMethods } from "./engineMutationMethods";
import { createEngineQueryMethods } from "./engineQueryMethods";
import { createEngineSessionMethods } from "./engineSessionMethods";
import {
  decodeSliceRevisions,
  decodeSliceSnapshot,
} from "./engineSliceDecoders";
import type {
  EngineSliceId,
  EngineSliceMethods,
  EngineSliceParamsMap,
  EngineSliceSnapshot,
} from "./engineSliceTypes";
import { decodeBase64, encodeBase64 } from "./engineWasmCodec";
import {
  decodeBackupExportResult,
  decodeBackupInspectResult,
  decodeBackupRestoreResult,
  decodeCalendarItems,
  decodeContainerSummary,
  decodeContainers,
  decodeDocuments,
  decodeMigrateResult,
  decodeReadDocumentResult,
  decodeSaveDocumentResult,
  decodeStringArray,
  decodeVersionInfo,
  optStringOrNull,
  prop,
  reqBoolean,
  reqNumber,
  reqString,
} from "./engineWasmDecoders";
import { assertBoundedPayload } from "./engineWasmState";
import { createEngineWorkflowMethods } from "./engineWorkflowMethods";

type EngineCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

function createContainerMethods(callJson: EngineCallJson) {
  return {
    deleteContainers(
      ids: ReadonlyArray<string>,
      options?: { readonly force?: boolean },
    ) {
      const res = callJson("deleteContainers", {
        ids: [...ids],
        ...(options?.force !== undefined ? { force: options.force } : {}),
      });
      const rawRetained = prop(res, "retainedSessionIds");
      return {
        deletedCount: reqNumber(res, "deletedCount", "deleteContainers"),
        ...(rawRetained !== undefined && rawRetained !== null
          ? {
              retainedSessionIds: decodeStringArray(
                res,
                "retainedSessionIds",
                "deleteContainers.retainedSessionIds",
              ),
            }
          : {}),
      };
    },
    getContainer(id: string) {
      const res = callJson("getContainer", { id });
      const raw = prop(res, "container");
      return raw === null || raw === undefined
        ? null
        : decodeContainerSummary(raw);
    },
    listChildContainers(parentId: string) {
      return decodeContainers(callJson("listChildContainers", { parentId }));
    },
    listContainers(organizationId?: string) {
      return decodeContainers(
        callJson(
          "listContainers",
          organizationId !== undefined ? { organizationId } : {},
        ),
      );
    },
    recordContainerTombstone(
      containerId: string,
      reason: "deleted" | "access_revoked",
      updatedAt?: string,
    ): EngineContainerTombstoneResult {
      const res = callJson("recordContainerTombstone", {
        containerId,
        reason,
        ...(updatedAt !== undefined ? { updatedAt } : {}),
      });
      const parsedReason = reqString(res, "reason", "recordContainerTombstone");
      if (parsedReason !== "deleted" && parsedReason !== "access_revoked") {
        throw new Error(`Invalid tombstone reason: ${parsedReason}`);
      }
      return {
        cleared: reqBoolean(res, "cleared", "recordContainerTombstone"),
        containerId: reqString(res, "containerId", "recordContainerTombstone"),
        generation: reqNumber(res, "generation", "recordContainerTombstone"),
        reason: parsedReason,
        updatedAt: reqString(res, "updatedAt", "recordContainerTombstone"),
      };
    },
    searchContainers(query: string, limit?: number) {
      return decodeStringArray(
        callJson("searchContainers", {
          query,
          ...(limit !== undefined ? { limit } : {}),
        }),
        "containerIds",
        "searchContainers",
      );
    },
    upsertContainer(
      params: Parameters<EngineDomainMethods["upsertContainer"]>[0],
    ) {
      const res = callJson("upsertContainer", { ...params });
      return { id: reqString(res, "id", "upsertContainer") };
    },
  };
}

function createDocumentMethods(
  callJson: EngineCallJson,
  runtimePeerSeed: string,
) {
  return {
    deleteDocument(
      localId: string,
      options?: { readonly force?: boolean; readonly purgeBlobs?: boolean },
    ) {
      const res = callJson("deleteDocument", {
        localId,
        ...(options?.force !== undefined ? { force: options.force } : {}),
        ...(options?.purgeBlobs !== undefined
          ? { purgeBlobs: options.purgeBlobs }
          : {}),
      });
      return {
        deleted: reqBoolean(res, "deleted", "deleteDocument"),
        failedBlobKeys: decodeStringArray(
          res,
          "failedBlobKeys",
          "deleteDocument",
        ),
        localId: reqString(res, "localId", "deleteDocument"),
        purgedBlobCount: reqNumber(res, "purgedBlobCount", "deleteDocument"),
      };
    },
    listDocumentContainerLinks(localId: string) {
      return decodeStringArray(
        callJson("listDocumentContainerLinks", { localId }),
        "containerIds",
        "listDocumentContainerLinks",
      );
    },
    listDocumentHistory(
      localId: string,
      options?: { readonly includePayloads?: boolean; readonly limit?: number },
    ) {
      return decodeHistoryItems(
        callJson("listDocumentHistory", {
          localId,
          ...(options?.includePayloads !== undefined
            ? { includePayloads: options.includePayloads }
            : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        }),
      );
    },
    readDocument(localId: string) {
      return decodeReadDocumentResult(callJson("readDocument", { localId }));
    },
    saveDocument(params: Parameters<EngineDomainMethods["saveDocument"]>[0]) {
      return decodeSaveDocumentResult(
        callJson("saveDocument", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    setDocumentContainerLinks(
      localId: string,
      containerIds: ReadonlyArray<string>,
    ) {
      return decodeStringArray(
        callJson("setDocumentContainerLinks", {
          containerIds: [...containerIds],
          localId,
        }),
        "containerIds",
        "setDocumentContainerLinks",
      );
    },
  };
}

function createProjectionQueryMethods(callJson: EngineCallJson) {
  return {
    listContacts(containerId?: string, limit?: number) {
      return decodeContacts(
        callJson("listContacts", {
          ...(containerId !== undefined ? { containerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
    listDocuments(containerId: string) {
      return decodeDocuments(callJson("listDocuments", { containerId }));
    },
    queryCalendar(startDate: string, endDate: string) {
      return decodeCalendarItems(
        callJson("queryCalendar", { endDate, startDate }),
      );
    },
    searchDocuments(query: string, limit?: number) {
      return decodeStringArray(
        callJson("searchDocuments", {
          query,
          ...(limit !== undefined ? { limit } : {}),
        }),
        "localIds",
        "searchDocuments",
      );
    },
  };
}

function createOrgAndRuntimeMethods(callJson: EngineCallJson) {
  return {
    getDeviceEnrollment(identityTrustDomain: string, userId: string) {
      return decodeEnrollment(
        callJson("getDeviceEnrollment", { identityTrustDomain, userId }),
      );
    },
    getSliceSnapshot<K extends EngineSliceId>(
      slice: K,
      params?: EngineSliceParamsMap[K],
    ): EngineSliceSnapshot<K> {
      return decodeSliceSnapshot(
        slice,
        callJson("getSliceSnapshot", {
          slice,
          ...(params !== undefined ? { params: { ...params } } : {}),
        }),
      );
    },
    listSliceRevisions() {
      return decodeSliceRevisions(callJson("listSliceRevisions", {}));
    },
    getOrgReadModel(organizationId: string, requesterUserId?: string) {
      return decodeOrgReadModel(
        callJson("getOrgReadModel", {
          organizationId,
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        }),
      );
    },
    listLocalIntents(options?: {
      readonly lane?: string;
      readonly status?: string;
      readonly limit?: number;
    }) {
      return decodeIntents(
        callJson("listLocalIntents", options ? { ...options } : {}),
      );
    },
    listLocalSyncNotices() {
      return decodeNotices(callJson("listLocalSyncNotices", {}));
    },
    listOrgSyncPauses() {
      return decodeOrgSyncPauses(callJson("listOrgSyncPauses", {}));
    },
    listSecurityIncidents(limit?: number) {
      return decodeIncidents(
        callJson("listSecurityIncidents", limit !== undefined ? { limit } : {}),
      );
    },
    recordSecurityIncident(input: EngineRecordSecurityIncidentInput) {
      return decodeRecordedIncident(
        callJson("recordSecurityIncident", { ...input }),
      );
    },
    migrateSchema() {
      return decodeMigrateResult(callJson("migrateSchema", {}));
    },
    setOrgSyncPause(
      organizationId: string,
      paused: boolean,
      resumeNonce?: string,
    ) {
      const res = callJson("setOrgSyncPause", {
        organizationId,
        paused,
        ...(resumeNonce !== undefined ? { resumeNonce } : {}),
      });
      return {
        organizationId: reqString(res, "organizationId", "setOrgSyncPause"),
        paused: reqBoolean(res, "paused", "setOrgSyncPause"),
        pausedCount: reqNumber(res, "pausedCount", "setOrgSyncPause"),
      };
    },
    version() {
      return decodeVersionInfo(callJson("version", {}));
    },
  };
}

function createBlobAndBackupMethods(callJson: EngineCallJson) {
  return {
    deleteBlob(storageKey: string) {
      callJson("deleteBlob", { storageKey });
    },
    exportBackup(
      exportOpts: Parameters<EngineDomainMethods["exportBackup"]>[0],
    ) {
      return decodeBackupExportResult(
        callJson("exportBackup", { ...exportOpts }),
        decodeBase64,
      );
    },
    inspectBackup(archiveBytes: Uint8Array, password?: string) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return decodeBackupInspectResult(
        callJson("inspectBackup", {
          archiveBase64: encodeBase64(archiveBytes),
          ...(password !== undefined ? { password } : {}),
        }),
      );
    },
    readBlob(storageKey: string) {
      const res = callJson("readBlob", { storageKey });
      const raw = optStringOrNull(res, "dataBase64", "readBlob");
      return raw === null ? null : decodeBase64(raw);
    },
    restoreBackup(
      archiveBytes: Uint8Array,
      restoreOpts: Parameters<EngineDomainMethods["restoreBackup"]>[1] = {},
    ) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return decodeBackupRestoreResult(
        callJson("restoreBackup", {
          ...restoreOpts,
          archiveBase64: encodeBase64(archiveBytes),
        }),
      );
    },
    writeBlob(storageKey: string, bytes: Uint8Array) {
      assertBoundedPayload(bytes, "blob payload");
      const res = callJson("writeBlob", {
        dataBase64: encodeBase64(bytes),
        storageKey,
      });
      return { byteLength: reqNumber(res, "byteLength", "writeBlob") };
    },
  };
}

export function createEngineDomainMethods(
  callJson: EngineCallJson,
  runtimePeerSeed: string,
): EngineDomainMethods & EngineSliceMethods {
  return {
    ...createBlobAndBackupMethods(callJson),
    ...createContainerMethods(callJson),
    ...createDocumentMethods(callJson, runtimePeerSeed),
    ...createEngineMutationMethods(callJson, runtimePeerSeed),
    ...createEngineQueryMethods(callJson),
    ...createEngineSessionMethods(callJson, runtimePeerSeed),
    ...createEngineWorkflowMethods(callJson, runtimePeerSeed),
    ...createOrgAndRuntimeMethods(callJson),
    ...createProjectionQueryMethods(callJson),
  };
}
