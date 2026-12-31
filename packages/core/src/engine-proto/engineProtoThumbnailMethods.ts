import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineListBlobsNeedingThumbnailsOptions,
  EngineRecordBlobThumbnailInput,
} from "../engine/engineQueryTypes";
import type { ListBlobsNeedingThumbnailsResponse } from "../generated/tearleads/engine/v1/thumbnails_pb";
import type { AsyncifyMethods } from "../transport";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import {
  type AsyncEngineProtoClients,
  BlobThumbnailStatus,
  type EngineProtoClients,
} from "./engineProtoClients";

export type EngineProtoThumbnailMethodKey =
  | "getBlobThumbnail"
  | "recordBlobThumbnail"
  | "deleteBlobThumbnail"
  | "clearBlobThumbnails"
  | "listBlobsNeedingThumbnails";

function decodeThumbnailStatus(
  status: BlobThumbnailStatus,
): EngineBlobThumbnailStatus {
  switch (status) {
    case BlobThumbnailStatus.READY:
      return "ready";
    case BlobThumbnailStatus.UNRENDERABLE:
      return "unrenderable";
    case BlobThumbnailStatus.RETRYABLE:
      return "retryable";
    default:
      throw new Error(`Invalid blob thumbnail status: ${String(status)}`);
  }
}

function encodeThumbnailStatus(
  status: EngineBlobThumbnailStatus,
): BlobThumbnailStatus {
  if (status === "ready") return BlobThumbnailStatus.READY;
  if (status === "unrenderable") return BlobThumbnailStatus.UNRENDERABLE;
  if (status === "retryable") return BlobThumbnailStatus.RETRYABLE;
  return BlobThumbnailStatus.UNSPECIFIED;
}

function mapThumbnailRecord(entry: {
  readonly attemptCount: number;
  readonly mimeType?: string | undefined;
  readonly nextRetryAtMs?: bigint | undefined;
  readonly rendererVersion: number;
  readonly status: BlobThumbnailStatus;
  readonly storageKey: string;
}): EngineBlobThumbnailRecord {
  return {
    attemptCount: entry.attemptCount,
    mimeType: entry.mimeType ?? null,
    nextRetryAtMs:
      entry.nextRetryAtMs !== undefined ? Number(entry.nextRetryAtMs) : null,
    rendererVersion: entry.rendererVersion,
    status: decodeThumbnailStatus(entry.status),
    storageKey: entry.storageKey,
  };
}

function buildRecordBlobThumbnailRequest(
  input: EngineRecordBlobThumbnailInput,
) {
  return {
    ...(input.mimeType !== null ? { mimeType: input.mimeType } : {}),
    ...(input.rendererVersion !== undefined
      ? {
          rendererVersion: toOptionalUint32(
            input.rendererVersion,
            "rendererVersion",
          ),
        }
      : {}),
    status: encodeThumbnailStatus(input.status),
    storageKey: input.storageKey,
  };
}

function buildListBlobsNeedingThumbnailsRequest(
  options?: EngineListBlobsNeedingThumbnailsOptions,
) {
  return {
    ...(options?.after !== undefined && options.after !== null
      ? { after: options.after }
      : {}),
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    ...(options?.rendererVersion !== undefined
      ? {
          rendererVersion: toOptionalUint32(
            options.rendererVersion,
            "rendererVersion",
          ),
        }
      : {}),
  };
}

function mapBlobsNeedingThumbnails(
  res: ListBlobsNeedingThumbnailsResponse,
): EngineBlobsNeedingThumbnailsResult {
  return {
    candidates: res.candidates.map((c) => ({
      byteLength: Number(c.byteLength),
      mimeType: c.mimeType,
      storageKey: c.storageKey,
    })),
    totalCount: Number(res.totalCount),
  };
}

export function createThumbnailProtoMethods(
  clients: EngineProtoClients,
): Pick<EngineDomainMethods, EngineProtoThumbnailMethodKey> {
  return {
    clearBlobThumbnails() {
      const res = clients.thumbnails.clearBlobThumbnails({});
      return { clearedCount: Number(res.clearedCount) };
    },
    deleteBlobThumbnail(storageKey) {
      const res = clients.thumbnails.deleteBlobThumbnail({ storageKey });
      return { deleted: res.deleted, storageKey: res.storageKey };
    },
    getBlobThumbnail(storageKey) {
      const res = clients.thumbnails.getBlobThumbnail({ storageKey });
      return res.thumbnail ? mapThumbnailRecord(res.thumbnail) : null;
    },
    listBlobsNeedingThumbnails(options) {
      return mapBlobsNeedingThumbnails(
        clients.thumbnails.listBlobsNeedingThumbnails(
          buildListBlobsNeedingThumbnailsRequest(options),
        ),
      );
    },
    recordBlobThumbnail(input) {
      return mapThumbnailRecord(
        clients.thumbnails.recordBlobThumbnail(
          buildRecordBlobThumbnailRequest(input),
        ),
      );
    },
  };
}

export function createAsyncThumbnailProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncifyMethods<Pick<EngineDomainMethods, EngineProtoThumbnailMethodKey>> {
  return {
    async clearBlobThumbnails() {
      const res = await clients.thumbnails.clearBlobThumbnails({});
      return { clearedCount: Number(res.clearedCount) };
    },
    async deleteBlobThumbnail(storageKey) {
      const res = await clients.thumbnails.deleteBlobThumbnail({ storageKey });
      return { deleted: res.deleted, storageKey: res.storageKey };
    },
    async getBlobThumbnail(storageKey) {
      const res = await clients.thumbnails.getBlobThumbnail({ storageKey });
      return res.thumbnail ? mapThumbnailRecord(res.thumbnail) : null;
    },
    async listBlobsNeedingThumbnails(options) {
      return mapBlobsNeedingThumbnails(
        await clients.thumbnails.listBlobsNeedingThumbnails(
          buildListBlobsNeedingThumbnailsRequest(options),
        ),
      );
    },
    async recordBlobThumbnail(input) {
      return mapThumbnailRecord(
        await clients.thumbnails.recordBlobThumbnail(
          buildRecordBlobThumbnailRequest(input),
        ),
      );
    },
  };
}
