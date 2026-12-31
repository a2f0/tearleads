import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { EngineDatabaseCharacteristicsResult } from "../engine/engineQueryTypes";
import type { EngineSliceMethods } from "../engine/engineSliceTypes";
import type {
  EngineBlobInfoDocumentReference,
  EngineBlobInfoInput,
  EngineBlobInfoItem,
  EngineBlobInfoListResult,
  EngineBlobInfoSortInput,
} from "../engine/engineWorkflowTypes";
import { assertBoundedPayload } from "../engine-wasm/engineWasmState";
import type { EngineWasmSyncMethods } from "../engine-wasm/engineWasmSyncTypes";
import type {
  EngineWasmMigrateResult,
  EngineWasmVersionInfo,
} from "../engine-wasm/engineWasmTypes";
import type { ListBlobInfoResponse } from "../generated/tearleads/engine/v1/blobs_pb";
import type {
  GetDatabaseCharacteristicsResponse,
  GetVersionResponse,
  MigrateSchemaResponse,
} from "../generated/tearleads/engine/v1/system_pb";
import {
  buildListBlobAttributionRequest,
  mapBlobVerifiedAttributionEvent,
  mapListBlobAttributionResponse,
} from "../provenance/engineProvenanceMappers";
import type {
  AsyncifyMethods,
  CoreAsyncTransport,
  CoreWasmTransport,
} from "../transport";
import {
  createAsyncBackupProtoMethods,
  createBackupProtoMethods,
  type EngineProtoBackupMethodKey,
  toOptionalBigInt,
} from "./engineProtoBackupMethods";
import {
  type AsyncEngineProtoClients,
  BlobInfoAttachmentKind,
  BlobInfoSortDirection,
  BlobInfoSortKey,
  createAsyncEngineProtoClients,
  createEngineProtoClients,
  type EngineProtoClients,
} from "./engineProtoClients";
import {
  createAsyncContainerProtoMethods,
  createContainerProtoMethods,
  type EngineProtoContainerMethodKey,
} from "./engineProtoContainerMethods";
import {
  createAsyncDocumentProtoMethods,
  createDocumentProtoMethods,
  type EngineProtoDocumentMethodKey,
} from "./engineProtoDocumentMethods";
import {
  createAsyncOrgProtoMethods,
  createOrgProtoMethods,
  type EngineProtoOrgMethodKey,
} from "./engineProtoOrgMethods";
import {
  createAsyncQueryProtoMethods,
  createQueryProtoMethods,
  type EngineProtoQueryMethodKey,
} from "./engineProtoQueryMethods";
import {
  createAsyncRemoteProtoMethods,
  createRemoteProtoMethods,
  type EngineProtoRemoteMethodKey,
} from "./engineProtoRemoteMethods";
import {
  createAsyncSessionProtoMethods,
  createSessionProtoMethods,
  type EngineProtoSessionMethodKey,
} from "./engineProtoSessionMethods";
import {
  type AsyncProtoSliceMethods,
  createAsyncSliceProtoMethods,
  createSliceProtoMethods,
  type EngineProtoSliceMethodKey,
} from "./engineProtoSliceMethods";
import {
  createAsyncSyncProtoMethods,
  createSyncProtoMethods,
  type EngineProtoSyncMethodKey,
} from "./engineProtoSyncMethods";
import {
  createAsyncThumbnailProtoMethods,
  createThumbnailProtoMethods,
  type EngineProtoThumbnailMethodKey,
} from "./engineProtoThumbnailMethods";

type EngineProtoCoreMethodKey =
  | "version"
  | "migrateSchema"
  | "getDatabaseCharacteristics"
  | "writeBlob"
  | "readBlob"
  | "deleteBlob"
  | "listBlobInfo"
  | "listBlobAttribution";

type EngineProtoMethodKey =
  | EngineProtoBackupMethodKey
  | EngineProtoContainerMethodKey
  | EngineProtoDocumentMethodKey
  | EngineProtoOrgMethodKey
  | EngineProtoQueryMethodKey
  | EngineProtoRemoteMethodKey
  | EngineProtoSessionMethodKey
  | EngineProtoSliceMethodKey
  | EngineProtoSyncMethodKey
  | EngineProtoThumbnailMethodKey
  | EngineProtoCoreMethodKey;

export type EngineProtoDomainMethods = Pick<
  EngineDomainMethods & EngineSliceMethods & EngineWasmSyncMethods,
  EngineProtoMethodKey
>;

export type AsyncEngineProtoDomainMethods = AsyncifyMethods<
  Pick<
    EngineDomainMethods & EngineWasmSyncMethods,
    Exclude<EngineProtoMethodKey, EngineProtoSliceMethodKey>
  >
> &
  AsyncProtoSliceMethods;

function encodeSort(sort: EngineBlobInfoSortInput): {
  readonly direction: BlobInfoSortDirection;
  readonly key: BlobInfoSortKey;
} {
  let key: BlobInfoSortKey;
  switch (sort.key) {
    case "byteLength":
      key = BlobInfoSortKey.BYTE_LENGTH;
      break;
    case "mimeType":
      key = BlobInfoSortKey.MIME_TYPE;
      break;
    case "updated":
      key = BlobInfoSortKey.CHANGED_AT;
      break;
  }
  const direction =
    sort.direction === "asc"
      ? BlobInfoSortDirection.ASC
      : BlobInfoSortDirection.DESC;
  return { direction, key };
}

function mapDatabaseCharacteristics(
  res: GetDatabaseCharacteristicsResponse,
): EngineDatabaseCharacteristicsResult {
  return {
    tableCount: res.tableCount,
    tables: res.tables.map((t) => ({
      name: t.name,
      rowCount: Number(t.rowCount),
    })),
    totalRowCount: Number(res.totalRowCount),
  };
}

function mapMigrateSchema(res: MigrateSchemaResponse): EngineWasmMigrateResult {
  return { schemaVersion: res.schemaVersion, tableCount: res.tableCount };
}

function mapVersion(res: GetVersionResponse): EngineWasmVersionInfo {
  return {
    registeredKinds: [...res.registeredKinds],
    schemaVersion: res.schemaVersion,
    tableCount: res.tableCount,
    version: res.version,
  };
}

function buildListBlobInfoRequest(input?: EngineBlobInfoInput) {
  return {
    ...(input?.limit !== undefined
      ? { limit: toOptionalBigInt(input.limit, "limit", false) }
      : {}),
    ...(input?.offset !== undefined
      ? { offset: toOptionalBigInt(input.offset, "offset", false) }
      : {}),
    ...(input?.query !== undefined ? { query: input.query } : {}),
    ...(input?.sort !== undefined ? { sort: encodeSort(input.sort) } : {}),
  };
}

function mapBlobInfoReferenceProvenance(
  ref: ListBlobInfoResponse["rows"][number]["references"][number],
) {
  return {
    binderDeviceId: ref.binderDeviceId ?? null,
    binderDeviceLabel: ref.binderDeviceLabel ?? null,
    binderKeyFingerprint: ref.binderKeyFingerprint ?? null,
    binderSignedAt: ref.binderSignedAt ?? null,
    binderUserId: ref.binderUserId ?? null,
    bindingId: ref.bindingId ?? null,
    previousBindingId: ref.previousBindingId ?? null,
    uploaderDeviceId: ref.uploaderDeviceId ?? null,
    uploaderDeviceLabel: ref.uploaderDeviceLabel ?? null,
    uploaderKeyFingerprint: ref.uploaderKeyFingerprint ?? null,
    uploaderSignedAt: ref.uploaderSignedAt ?? null,
    uploaderUserId: ref.uploaderUserId ?? null,
  };
}

function mapBlobInfoReference(
  ref: ListBlobInfoResponse["rows"][number]["references"][number],
): EngineBlobInfoDocumentReference {
  return {
    attachmentKind:
      ref.attachmentKind === BlobInfoAttachmentKind.PENDING
        ? "pending"
        : "local",
    blobId: ref.blobId ?? null,
    byteLength: Number(ref.byteLength),
    containerId: ref.containerId ?? null,
    createdAt: ref.createdAt ?? null,
    documentIcon: ref.documentIcon ?? null,
    documentId: ref.documentId ?? null,
    documentKind: ref.documentKind ?? null,
    documentTitle: ref.documentTitle ?? null,
    localId: ref.localId,
    mimeType: ref.mimeType ?? null,
    name: ref.name ?? null,
    slotId: ref.slotId,
    storageKey: ref.storageKey,
    updatedAt: ref.updatedAt ?? null,
    ...mapBlobInfoReferenceProvenance(ref),
  };
}

function mapBlobInfoRow(
  row: ListBlobInfoResponse["rows"][number],
): EngineBlobInfoItem {
  return {
    attributionEvents: row.attributionEvents.map(
      mapBlobVerifiedAttributionEvent,
    ),
    blobId: row.blobId ?? null,
    byteLength: Number(row.byteLength),
    createdAt: row.createdAt ?? null,
    documentCount: Number(row.documentCount),
    key: row.key,
    mimeType: row.mimeType ?? null,
    name: row.name ?? null,
    organizationId: row.organizationId ?? null,
    referenceCount: Number(row.referenceCount),
    references: row.references.map(mapBlobInfoReference),
    storageKey: row.storageKey,
    updatedAt: row.updatedAt ?? null,
    uploaderDeviceId: row.uploaderDeviceId ?? null,
    uploaderDeviceLabel: row.uploaderDeviceLabel ?? null,
    uploaderKeyFingerprint: row.uploaderKeyFingerprint ?? null,
    uploaderSignedAt: row.uploaderSignedAt ?? null,
    uploaderUserId: row.uploaderUserId ?? null,
  };
}

function mapBlobInfoList(res: ListBlobInfoResponse): EngineBlobInfoListResult {
  return {
    rows: res.rows.map(mapBlobInfoRow),
    totalCount: Number(res.totalCount),
  };
}

function createCoreProtoMethods(
  clients: EngineProtoClients,
): Pick<EngineDomainMethods, EngineProtoCoreMethodKey> {
  return {
    deleteBlob(storageKey) {
      clients.blobs.deleteBlob({ storageKey });
    },
    getDatabaseCharacteristics() {
      return mapDatabaseCharacteristics(
        clients.system.getDatabaseCharacteristics({}),
      );
    },
    listBlobAttribution(input) {
      return mapListBlobAttributionResponse(
        clients.blobs.listBlobAttribution(
          buildListBlobAttributionRequest(input),
        ),
      );
    },
    listBlobInfo(input) {
      return mapBlobInfoList(
        clients.blobs.listBlobInfo(buildListBlobInfoRequest(input)),
      );
    },
    migrateSchema() {
      return mapMigrateSchema(clients.system.migrateSchema({}));
    },
    readBlob(storageKey) {
      return clients.blobs.readBlob({ storageKey }).data ?? null;
    },
    version() {
      return mapVersion(clients.system.getVersion({}));
    },
    writeBlob(storageKey, bytes) {
      assertBoundedPayload(bytes, "blob payload");
      const res = clients.blobs.writeBlob({ data: bytes, storageKey });
      return { byteLength: Number(res.byteLength) };
    },
  };
}

function createAsyncCoreProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncifyMethods<Pick<EngineDomainMethods, EngineProtoCoreMethodKey>> {
  return {
    async deleteBlob(storageKey) {
      await clients.blobs.deleteBlob({ storageKey });
    },
    async getDatabaseCharacteristics() {
      return mapDatabaseCharacteristics(
        await clients.system.getDatabaseCharacteristics({}),
      );
    },
    async listBlobAttribution(input) {
      return mapListBlobAttributionResponse(
        await clients.blobs.listBlobAttribution(
          buildListBlobAttributionRequest(input),
        ),
      );
    },
    async listBlobInfo(input) {
      return mapBlobInfoList(
        await clients.blobs.listBlobInfo(buildListBlobInfoRequest(input)),
      );
    },
    async migrateSchema() {
      return mapMigrateSchema(await clients.system.migrateSchema({}));
    },
    async readBlob(storageKey) {
      return (await clients.blobs.readBlob({ storageKey })).data ?? null;
    },
    async version() {
      return mapVersion(await clients.system.getVersion({}));
    },
    async writeBlob(storageKey, bytes) {
      assertBoundedPayload(bytes, "blob payload");
      const res = await clients.blobs.writeBlob({ data: bytes, storageKey });
      return { byteLength: Number(res.byteLength) };
    },
  };
}

/**
 * Implements the full stateful engine method surface (`EngineDomainMethods`,
 * `EngineSliceMethods`, and `EngineWasmSyncMethods`) directly over generated
 * `tearleads.engine.v1.*` Protobuf clients so `EngineWasmHost` and
 * `NativeEngineHost` share one binary wire path with zero base64 encoding for
 * blobs, keys, HTTP sync bodies, and `.tbu` backup archives/chunks.
 */
export function createEngineProtoMethods(
  transport: CoreWasmTransport,
  runtimePeerSeed: string,
): EngineProtoDomainMethods {
  const clients = createEngineProtoClients(transport);
  return {
    ...createBackupProtoMethods(clients),
    ...createContainerProtoMethods(clients, runtimePeerSeed),
    ...createCoreProtoMethods(clients),
    ...createDocumentProtoMethods(clients, runtimePeerSeed),
    ...createOrgProtoMethods(clients),
    ...createQueryProtoMethods(clients),
    ...createRemoteProtoMethods(clients),
    ...createSessionProtoMethods(clients, runtimePeerSeed),
    ...createSliceProtoMethods(clients),
    ...createSyncProtoMethods(clients, runtimePeerSeed),
    ...createThumbnailProtoMethods(clients),
  };
}

/**
 * Async counterpart of {@link createEngineProtoMethods} for `AsyncEngineHost`
 * bridges (Electrobun loopback HTTP, Capacitor native plugin, or other async
 * remote engine hosts).
 */
export function createAsyncEngineProtoMethods(
  transport: CoreAsyncTransport,
  runtimePeerSeed: string,
): AsyncEngineProtoDomainMethods {
  const clients = createAsyncEngineProtoClients(transport);
  return {
    ...createAsyncBackupProtoMethods(clients),
    ...createAsyncContainerProtoMethods(clients, runtimePeerSeed),
    ...createAsyncCoreProtoMethods(clients),
    ...createAsyncDocumentProtoMethods(clients, runtimePeerSeed),
    ...createAsyncOrgProtoMethods(clients),
    ...createAsyncQueryProtoMethods(clients),
    ...createAsyncRemoteProtoMethods(clients),
    ...createAsyncSessionProtoMethods(clients, runtimePeerSeed),
    ...createAsyncSliceProtoMethods(clients),
    ...createAsyncSyncProtoMethods(clients, runtimePeerSeed),
    ...createAsyncThumbnailProtoMethods(clients),
  };
}
