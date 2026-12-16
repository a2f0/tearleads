import type { EngineDomainMethods } from "./engineCommandTypes";
import {
  createAsyncBackupProtoMethods,
  createBackupProtoMethods,
  type EngineProtoBackupMethodKey,
  toOptionalBigInt,
  toOptionalUint32,
} from "./engineProtoBackupMethods";
import {
  type AsyncEngineProtoClients,
  BlobInfoAttachmentKind,
  BlobInfoSortDirection,
  BlobInfoSortKey,
  BlobThumbnailStatus,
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
import type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineDatabaseCharacteristicsResult,
} from "./engineQueryTypes";
import type { EngineSliceMethods } from "./engineSliceTypes";
import { assertBoundedPayload } from "./engineWasmState";
import type { EngineWasmSyncMethods } from "./engineWasmSyncTypes";
import type {
  EngineWasmMigrateResult,
  EngineWasmVersionInfo,
} from "./engineWasmTypes";
import type {
  EngineBlobInfoDocumentReference,
  EngineBlobInfoInput,
  EngineBlobInfoItem,
  EngineBlobInfoListResult,
  EngineBlobInfoSortInput,
} from "./engineWorkflowTypes";
import type { ListBlobInfoResponse } from "./generated/tearleads/engine/v1/blobs_pb";
import type {
  GetDatabaseCharacteristicsResponse,
  GetVersionResponse,
  MigrateSchemaResponse,
} from "./generated/tearleads/engine/v1/system_pb";
import type { ListBlobsNeedingThumbnailsResponse } from "./generated/tearleads/engine/v1/thumbnails_pb";
import type {
  AsyncifyMethods,
  CoreAsyncTransport,
  CoreWasmTransport,
} from "./transport";

type EngineProtoCoreMethodKey =
  | "version"
  | "migrateSchema"
  | "getDatabaseCharacteristics"
  | "writeBlob"
  | "readBlob"
  | "deleteBlob"
  | "listBlobInfo"
  | "getBlobThumbnail"
  | "recordBlobThumbnail"
  | "deleteBlobThumbnail"
  | "listBlobsNeedingThumbnails";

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

function decodeThumbnailStatus(
  status: BlobThumbnailStatus,
): EngineBlobThumbnailStatus {
  switch (status) {
    case BlobThumbnailStatus.READY:
      return "ready";
    case BlobThumbnailStatus.UNRENDERABLE:
      return "unrenderable";
    default:
      throw new Error(`Invalid blob thumbnail status: ${String(status)}`);
  }
}

function encodeThumbnailStatus(
  status: EngineBlobThumbnailStatus,
): BlobThumbnailStatus {
  if (status === "ready") return BlobThumbnailStatus.READY;
  if (status === "unrenderable") return BlobThumbnailStatus.UNRENDERABLE;
  return BlobThumbnailStatus.UNSPECIFIED;
}

function mapThumbnailRecord(entry: {
  readonly mimeType?: string | undefined;
  readonly status: BlobThumbnailStatus;
  readonly storageKey: string;
}): EngineBlobThumbnailRecord {
  return {
    mimeType: entry.mimeType ?? null,
    status: decodeThumbnailStatus(entry.status),
    storageKey: entry.storageKey,
  };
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

function mapBlobInfoRow(
  row: ListBlobInfoResponse["rows"][number],
): EngineBlobInfoItem {
  const references: EngineBlobInfoDocumentReference[] = row.references.map(
    (ref) => ({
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
    }),
  );
  return {
    blobId: row.blobId ?? null,
    byteLength: Number(row.byteLength),
    createdAt: row.createdAt ?? null,
    documentCount: Number(row.documentCount),
    key: row.key,
    mimeType: row.mimeType ?? null,
    name: row.name ?? null,
    organizationId: row.organizationId ?? null,
    referenceCount: Number(row.referenceCount),
    references,
    storageKey: row.storageKey,
    updatedAt: row.updatedAt ?? null,
  };
}

function mapBlobInfoList(res: ListBlobInfoResponse): EngineBlobInfoListResult {
  return {
    rows: res.rows.map(mapBlobInfoRow),
    totalCount: Number(res.totalCount),
  };
}

function buildListBlobsNeedingThumbnailsRequest(options?: {
  readonly after?: string | null;
  readonly limit?: number;
}) {
  return {
    ...(options?.after !== undefined && options.after !== null
      ? { after: options.after }
      : {}),
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
  };
}

function mapBlobsNeedingThumbnails(
  res: ListBlobsNeedingThumbnailsResponse,
): EngineBlobsNeedingThumbnailsResult {
  return {
    candidates: res.candidates.map((c) => ({
      mimeType: c.mimeType,
      storageKey: c.storageKey,
    })),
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
    deleteBlobThumbnail(storageKey) {
      const res = clients.thumbnails.deleteBlobThumbnail({ storageKey });
      return { deleted: res.deleted, storageKey: res.storageKey };
    },
    getBlobThumbnail(storageKey) {
      const res = clients.thumbnails.getBlobThumbnail({ storageKey });
      return res.thumbnail ? mapThumbnailRecord(res.thumbnail) : null;
    },
    getDatabaseCharacteristics() {
      return mapDatabaseCharacteristics(
        clients.system.getDatabaseCharacteristics({}),
      );
    },
    listBlobInfo(input) {
      return mapBlobInfoList(
        clients.blobs.listBlobInfo(buildListBlobInfoRequest(input)),
      );
    },
    listBlobsNeedingThumbnails(options) {
      return mapBlobsNeedingThumbnails(
        clients.thumbnails.listBlobsNeedingThumbnails(
          buildListBlobsNeedingThumbnailsRequest(options),
        ),
      );
    },
    migrateSchema() {
      return mapMigrateSchema(clients.system.migrateSchema({}));
    },
    readBlob(storageKey) {
      return clients.blobs.readBlob({ storageKey }).data ?? null;
    },
    recordBlobThumbnail(input) {
      return mapThumbnailRecord(
        clients.thumbnails.recordBlobThumbnail({
          ...(input.mimeType !== null ? { mimeType: input.mimeType } : {}),
          status: encodeThumbnailStatus(input.status),
          storageKey: input.storageKey,
        }),
      );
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
    async deleteBlobThumbnail(storageKey) {
      const res = await clients.thumbnails.deleteBlobThumbnail({ storageKey });
      return { deleted: res.deleted, storageKey: res.storageKey };
    },
    async getBlobThumbnail(storageKey) {
      const res = await clients.thumbnails.getBlobThumbnail({ storageKey });
      return res.thumbnail ? mapThumbnailRecord(res.thumbnail) : null;
    },
    async getDatabaseCharacteristics() {
      return mapDatabaseCharacteristics(
        await clients.system.getDatabaseCharacteristics({}),
      );
    },
    async listBlobInfo(input) {
      return mapBlobInfoList(
        await clients.blobs.listBlobInfo(buildListBlobInfoRequest(input)),
      );
    },
    async listBlobsNeedingThumbnails(options) {
      return mapBlobsNeedingThumbnails(
        await clients.thumbnails.listBlobsNeedingThumbnails(
          buildListBlobsNeedingThumbnailsRequest(options),
        ),
      );
    },
    async migrateSchema() {
      return mapMigrateSchema(await clients.system.migrateSchema({}));
    },
    async readBlob(storageKey) {
      return (await clients.blobs.readBlob({ storageKey })).data ?? null;
    },
    async recordBlobThumbnail(input) {
      return mapThumbnailRecord(
        await clients.thumbnails.recordBlobThumbnail({
          ...(input.mimeType !== null ? { mimeType: input.mimeType } : {}),
          status: encodeThumbnailStatus(input.status),
          storageKey: input.storageKey,
        }),
      );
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
  };
}
