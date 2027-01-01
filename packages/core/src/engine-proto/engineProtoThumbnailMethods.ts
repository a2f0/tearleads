import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type {
  EngineBlobsNeedingThumbnailsResult,
  EngineBlobThumbnailRecord,
  EngineBlobThumbnailStatus,
  EngineListBlobsNeedingThumbnailsOptions,
  EngineRecordBlobThumbnailInput,
} from "../engine/engineQueryTypes";
import type { ListBlobsNeedingThumbnailsResponse } from "../generated/tearleads/engine/v1/thumbnails_pb";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { BlobThumbnailStatus } from "./engineProtoClients";
import { createServiceRpcBinder } from "./engineProtoRpc";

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

type EngineThumbnailProtoMethods = Pick<
  EngineDomainMethods,
  EngineProtoThumbnailMethodKey
>;

export function createThumbnailProtoBindings() {
  const thumbnails = createServiceRpcBinder("thumbnails");
  return thumbnails.bind<EngineThumbnailProtoMethods>()({
    clearBlobThumbnails: [
      () => ({}),
      (res) => ({ clearedCount: Number(res.clearedCount) }),
    ],
    deleteBlobThumbnail: [
      (storageKey) => ({ storageKey }),
      (res) => ({ deleted: res.deleted, storageKey: res.storageKey }),
    ],
    getBlobThumbnail: [
      (storageKey) => ({ storageKey }),
      (res) => (res.thumbnail ? mapThumbnailRecord(res.thumbnail) : null),
    ],
    listBlobsNeedingThumbnails: [
      buildListBlobsNeedingThumbnailsRequest,
      mapBlobsNeedingThumbnails,
    ],
    recordBlobThumbnail: [buildRecordBlobThumbnailRequest, mapThumbnailRecord],
  });
}
