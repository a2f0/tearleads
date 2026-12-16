import type { EngineDomainMethods } from "./engineCommandTypes";
import {
  createBackupProtoMethods,
  type EngineProtoBackupMethodKey,
  toOptionalBigInt,
  toOptionalUint32,
} from "./engineProtoBackupMethods";
import {
  BlobInfoAttachmentKind,
  BlobInfoSortDirection,
  BlobInfoSortKey,
  BlobThumbnailStatus,
  createEngineProtoClients,
  type EngineProtoClients,
} from "./engineProtoClients";
import type {
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineQueryMethods,
} from "./engineQueryTypes";
import {
  type EngineSliceMethods,
  type EngineSliceRevisionEntry,
  isEngineSliceId,
} from "./engineSliceTypes";
import { assertBoundedPayload } from "./engineWasmState";
import type {
  EngineBlobInfoDocumentReference,
  EngineBlobInfoItem,
  EngineBlobInfoSortInput,
} from "./engineWorkflowTypes";
import type { CoreWasmTransport } from "./transport";

export type EngineProtoMethodKey =
  | EngineProtoBackupMethodKey
  | "version"
  | "migrateSchema"
  | "getDatabaseCharacteristics"
  | "listSliceRevisions"
  | "writeBlob"
  | "readBlob"
  | "deleteBlob"
  | "listBlobInfo"
  | "getBlobThumbnail"
  | "recordBlobThumbnail"
  | "deleteBlobThumbnail"
  | "listBlobsNeedingThumbnails";

export type EngineProtoDomainMethods = Pick<
  EngineDomainMethods & EngineSliceMethods,
  EngineProtoMethodKey
>;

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

function createSystemAndSliceProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineProtoDomainMethods,
  | "version"
  | "migrateSchema"
  | "getDatabaseCharacteristics"
  | "listSliceRevisions"
> {
  return {
    getDatabaseCharacteristics() {
      const res = clients.system.getDatabaseCharacteristics({});
      return {
        tableCount: res.tableCount,
        tables: res.tables.map((t) => ({
          name: t.name,
          rowCount: Number(t.rowCount),
        })),
        totalRowCount: Number(res.totalRowCount),
      };
    },
    listSliceRevisions(): ReadonlyArray<EngineSliceRevisionEntry> {
      const res = clients.slices.listSliceRevisions({});
      return res.revisions.map((entry) => {
        if (!isEngineSliceId(entry.slice)) {
          throw new Error(`Invalid engine slice id: ${entry.slice}`);
        }
        return {
          revision: Number(entry.revision),
          slice: entry.slice,
        };
      });
    },
    migrateSchema() {
      const res = clients.system.migrateSchema({});
      return {
        schemaVersion: res.schemaVersion,
        tableCount: res.tableCount,
      };
    },
    version() {
      const res = clients.system.getVersion({});
      return {
        registeredKinds: [...res.registeredKinds],
        schemaVersion: res.schemaVersion,
        tableCount: res.tableCount,
        version: res.version,
      };
    },
  };
}

function mapBlobInfoRow(
  row: ReturnType<EngineProtoClients["blobs"]["listBlobInfo"]>["rows"][number],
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

function createBlobProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineProtoDomainMethods,
  "writeBlob" | "readBlob" | "deleteBlob" | "listBlobInfo"
> {
  return {
    deleteBlob(storageKey) {
      clients.blobs.deleteBlob({ storageKey });
    },
    listBlobInfo(input) {
      const res = clients.blobs.listBlobInfo({
        ...(input?.limit !== undefined
          ? { limit: toOptionalBigInt(input.limit, "limit", false) }
          : {}),
        ...(input?.offset !== undefined
          ? { offset: toOptionalBigInt(input.offset, "offset", false) }
          : {}),
        ...(input?.query !== undefined ? { query: input.query } : {}),
        ...(input?.sort !== undefined ? { sort: encodeSort(input.sort) } : {}),
      });
      return {
        rows: res.rows.map(mapBlobInfoRow),
        totalCount: Number(res.totalCount),
      };
    },
    readBlob(storageKey) {
      const res = clients.blobs.readBlob({ storageKey });
      return res.data ?? null;
    },
    writeBlob(storageKey, bytes) {
      assertBoundedPayload(bytes, "blob payload");
      const res = clients.blobs.writeBlob({ data: bytes, storageKey });
      return { byteLength: Number(res.byteLength) };
    },
  };
}

function createThumbnailProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineQueryMethods,
  | "getBlobThumbnail"
  | "recordBlobThumbnail"
  | "deleteBlobThumbnail"
  | "listBlobsNeedingThumbnails"
> {
  return {
    deleteBlobThumbnail(storageKey) {
      const res = clients.thumbnails.deleteBlobThumbnail({ storageKey });
      return { deleted: res.deleted, storageKey: res.storageKey };
    },
    getBlobThumbnail(storageKey) {
      const res = clients.thumbnails.getBlobThumbnail({ storageKey });
      return res.thumbnail ? mapThumbnailRecord(res.thumbnail) : null;
    },
    listBlobsNeedingThumbnails(options) {
      const res = clients.thumbnails.listBlobsNeedingThumbnails({
        ...(options?.after !== undefined && options.after !== null
          ? { after: options.after }
          : {}),
        ...(options?.limit !== undefined
          ? { limit: toOptionalUint32(options.limit, "limit") }
          : {}),
      });
      return {
        candidates: res.candidates.map((c) => ({
          mimeType: c.mimeType,
          storageKey: c.storageKey,
        })),
        totalCount: Number(res.totalCount),
      };
    },
    recordBlobThumbnail(input) {
      const res = clients.thumbnails.recordBlobThumbnail({
        ...(input.mimeType !== null ? { mimeType: input.mimeType } : {}),
        status: encodeThumbnailStatus(input.status),
        storageKey: input.storageKey,
      });
      return mapThumbnailRecord(res);
    },
  };
}

/**
 * Implements the Protobuf-backed slice of `EngineDomainMethods` and
 * `EngineSliceMethods` directly over generated `tearleads.engine.v1.*` clients
 * so `EngineWasmHost` and `NativeEngineHost` share one binary wire path with
 * zero base64 encoding for blobs, keys, and `.tbu` backup archives/chunks.
 */
export function createEngineProtoMethods(
  transport: CoreWasmTransport,
): EngineProtoDomainMethods {
  const clients = createEngineProtoClients(transport);
  return {
    ...createBackupProtoMethods(clients),
    ...createBlobProtoMethods(clients),
    ...createSystemAndSliceProtoMethods(clients),
    ...createThumbnailProtoMethods(clients),
  };
}
