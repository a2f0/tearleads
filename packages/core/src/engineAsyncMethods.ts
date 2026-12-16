import {
  type AsyncEngineSyncMethods,
  createAsyncSyncMethods,
} from "./engineAsyncSyncMethods";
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
} from "./engineCommandTypes";
import { createAsyncMutationMethods } from "./engineMutationMethods";
import { createAsyncEngineProtoMethods } from "./engineProtoMethods";
import { createAsyncQueryMethods } from "./engineQueryMethods";
import { createAsyncSessionMethods } from "./engineSessionMethods";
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
import { createAsyncWorkflowMethods } from "./engineWorkflowMethods";
import type { CoreAsyncTransport } from "./transport";

export type AsyncEngineCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type AsyncifyMethods<T> = {
  readonly [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<R>
    : T[K];
};

export interface AsyncEngineSliceMethods {
  listSliceRevisions(): Promise<
    ReturnType<EngineSliceMethods["listSliceRevisions"]>
  >;
  getSliceSnapshot<K extends EngineSliceId>(
    slice: K,
    params?: EngineSliceParamsMap[K],
  ): Promise<EngineSliceSnapshot<K>>;
}

export type AsyncEngineHost = AsyncifyMethods<EngineDomainMethods> &
  AsyncEngineSliceMethods &
  AsyncEngineSyncMethods;

function createAsyncContainerMethods(
  callJson: AsyncEngineCallJson,
): Pick<
  AsyncifyMethods<EngineDomainMethods>,
  | "deleteContainers"
  | "getContainer"
  | "listChildContainers"
  | "listContainers"
  | "recordContainerTombstone"
  | "searchContainers"
  | "upsertContainer"
> {
  return {
    async deleteContainers(ids, options) {
      const res = await callJson("deleteContainers", {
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
    async getContainer(id) {
      const res = await callJson("getContainer", { id });
      const raw = prop(res, "container");
      return raw === null || raw === undefined
        ? null
        : decodeContainerSummary(raw);
    },
    async listChildContainers(parentId) {
      return decodeContainers(
        await callJson("listChildContainers", { parentId }),
      );
    },
    async listContainers(organizationId) {
      return decodeContainers(
        await callJson(
          "listContainers",
          organizationId !== undefined ? { organizationId } : {},
        ),
      );
    },
    async recordContainerTombstone(
      containerId,
      reason,
      updatedAt,
    ): Promise<EngineContainerTombstoneResult> {
      const res = await callJson("recordContainerTombstone", {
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
    async searchContainers(query, limit) {
      return decodeStringArray(
        await callJson("searchContainers", {
          query,
          ...(limit !== undefined ? { limit } : {}),
        }),
        "containerIds",
        "searchContainers",
      );
    },
    async upsertContainer(params) {
      const res = await callJson("upsertContainer", { ...params });
      return { id: reqString(res, "id", "upsertContainer") };
    },
  };
}

function createAsyncDocumentMethods(
  callJson: AsyncEngineCallJson,
  runtimePeerSeed: string,
): Pick<
  AsyncifyMethods<EngineDomainMethods>,
  | "deleteDocument"
  | "listDocumentContainerLinks"
  | "listDocumentHistory"
  | "readDocument"
  | "saveDocument"
  | "setDocumentContainerLinks"
> {
  return {
    async deleteDocument(localId, options) {
      const res = await callJson("deleteDocument", {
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
    async listDocumentContainerLinks(localId) {
      return decodeStringArray(
        await callJson("listDocumentContainerLinks", { localId }),
        "containerIds",
        "listDocumentContainerLinks",
      );
    },
    async listDocumentHistory(localId, options) {
      return decodeHistoryItems(
        await callJson("listDocumentHistory", {
          localId,
          ...(options?.includePayloads !== undefined
            ? { includePayloads: options.includePayloads }
            : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        }),
      );
    },
    async readDocument(localId) {
      return decodeReadDocumentResult(
        await callJson("readDocument", { localId }),
      );
    },
    async saveDocument(params) {
      return decodeSaveDocumentResult(
        await callJson("saveDocument", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async setDocumentContainerLinks(localId, containerIds) {
      return decodeStringArray(
        await callJson("setDocumentContainerLinks", {
          containerIds: [...containerIds],
          localId,
        }),
        "containerIds",
        "setDocumentContainerLinks",
      );
    },
  };
}

function createAsyncProjectionAndOrgMethods(
  callJson: AsyncEngineCallJson,
): Pick<
  AsyncifyMethods<EngineDomainMethods>,
  | "getDeviceEnrollment"
  | "getOrgReadModel"
  | "listContacts"
  | "listDocuments"
  | "listLocalIntents"
  | "listLocalSyncNotices"
  | "listOrgSyncPauses"
  | "listSecurityIncidents"
  | "migrateSchema"
  | "queryCalendar"
  | "recordSecurityIncident"
  | "searchDocuments"
  | "setOrgSyncPause"
  | "version"
> &
  AsyncEngineSliceMethods {
  return {
    async getDeviceEnrollment(identityTrustDomain, userId) {
      return decodeEnrollment(
        await callJson("getDeviceEnrollment", { identityTrustDomain, userId }),
      );
    },
    async getOrgReadModel(organizationId, requesterUserId) {
      return decodeOrgReadModel(
        await callJson("getOrgReadModel", {
          organizationId,
          ...(requesterUserId !== undefined ? { requesterUserId } : {}),
        }),
      );
    },
    async getSliceSnapshot<K extends EngineSliceId>(
      slice: K,
      params?: EngineSliceParamsMap[K],
    ): Promise<EngineSliceSnapshot<K>> {
      return decodeSliceSnapshot(
        slice,
        await callJson("getSliceSnapshot", {
          slice,
          ...(params !== undefined ? { params: { ...params } } : {}),
        }),
      );
    },
    async listContacts(containerId, limit) {
      return decodeContacts(
        await callJson("listContacts", {
          ...(containerId !== undefined ? { containerId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    },
    async listDocuments(containerId) {
      return decodeDocuments(await callJson("listDocuments", { containerId }));
    },
    async listLocalIntents(options) {
      return decodeIntents(
        await callJson("listLocalIntents", options ? { ...options } : {}),
      );
    },
    async listLocalSyncNotices() {
      return decodeNotices(await callJson("listLocalSyncNotices", {}));
    },
    async listOrgSyncPauses() {
      return decodeOrgSyncPauses(await callJson("listOrgSyncPauses", {}));
    },
    async listSecurityIncidents(limit) {
      return decodeIncidents(
        await callJson(
          "listSecurityIncidents",
          limit !== undefined ? { limit } : {},
        ),
      );
    },
    async listSliceRevisions() {
      return decodeSliceRevisions(await callJson("listSliceRevisions", {}));
    },
    async migrateSchema() {
      return decodeMigrateResult(await callJson("migrateSchema", {}));
    },
    async queryCalendar(startDate, endDate) {
      return decodeCalendarItems(
        await callJson("queryCalendar", { endDate, startDate }),
      );
    },
    async recordSecurityIncident(input) {
      return decodeRecordedIncident(
        await callJson("recordSecurityIncident", { ...input }),
      );
    },
    async searchDocuments(query, limit) {
      return decodeStringArray(
        await callJson("searchDocuments", {
          query,
          ...(limit !== undefined ? { limit } : {}),
        }),
        "localIds",
        "searchDocuments",
      );
    },
    async setOrgSyncPause(organizationId, paused, resumeNonce) {
      const res = await callJson("setOrgSyncPause", {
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
    async version() {
      return decodeVersionInfo(await callJson("version", {}));
    },
  };
}

function createAsyncBlobAndBackupMethods(
  callJson: AsyncEngineCallJson,
): Pick<
  AsyncifyMethods<EngineDomainMethods>,
  | "deleteBlob"
  | "exportBackup"
  | "inspectBackup"
  | "readBlob"
  | "restoreBackup"
  | "writeBlob"
> {
  return {
    async deleteBlob(storageKey) {
      await callJson("deleteBlob", { storageKey });
    },
    async exportBackup(exportOpts) {
      return decodeBackupExportResult(
        await callJson("exportBackup", { ...exportOpts }),
        decodeBase64,
      );
    },
    async inspectBackup(archiveBytes, password) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return decodeBackupInspectResult(
        await callJson("inspectBackup", {
          archiveBase64: encodeBase64(archiveBytes),
          ...(password !== undefined ? { password } : {}),
        }),
      );
    },
    async readBlob(storageKey) {
      const res = await callJson("readBlob", { storageKey });
      const raw = optStringOrNull(res, "dataBase64", "readBlob");
      return raw === null ? null : decodeBase64(raw);
    },
    async restoreBackup(archiveBytes, restoreOpts = {}) {
      assertBoundedPayload(archiveBytes, "backup archive");
      return decodeBackupRestoreResult(
        await callJson("restoreBackup", {
          ...restoreOpts,
          archiveBase64: encodeBase64(archiveBytes),
        }),
      );
    },
    async writeBlob(storageKey, bytes) {
      assertBoundedPayload(bytes, "blob payload");
      const res = await callJson("writeBlob", {
        dataBase64: encodeBase64(bytes),
        storageKey,
      });
      return { byteLength: reqNumber(res, "byteLength", "writeBlob") };
    },
  };
}

/**
 * Builds an async typed Rust engine client over any remote `callJson` channel
 * (such as Electrobun's loopback native bridge or Capacitor's Android/iOS
 * plugin bridge invoking `tearleads_native_engine_call`). When `protoTransport`
 * is provided, all migrated `tearleads.engine.*` methods dispatch over binary
 * Protobuf (`tearleads_native_engine_proto_call`) with zero base64 encoding.
 */
export function createAsyncEngineHost(
  callJson: AsyncEngineCallJson,
  runtimePeerSeed?: string,
  protoTransport?: CoreAsyncTransport,
): AsyncEngineHost {
  const peerSeed =
    runtimePeerSeed && runtimePeerSeed.length > 0
      ? runtimePeerSeed
      : crypto.randomUUID();
  return {
    ...createAsyncBlobAndBackupMethods(callJson),
    ...createAsyncContainerMethods(callJson),
    ...createAsyncDocumentMethods(callJson, peerSeed),
    ...createAsyncMutationMethods(callJson, peerSeed),
    ...createAsyncQueryMethods(callJson),
    ...createAsyncSessionMethods(callJson, peerSeed),
    ...createAsyncWorkflowMethods(callJson, peerSeed),
    ...createAsyncProjectionAndOrgMethods(callJson),
    ...createAsyncSyncMethods(callJson, peerSeed),
    ...(protoTransport ? createAsyncEngineProtoMethods(protoTransport) : {}),
  };
}
