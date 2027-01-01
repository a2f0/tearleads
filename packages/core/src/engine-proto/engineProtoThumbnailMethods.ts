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
import { createEnumDecoder } from "./engineProtoCodec";
import { createServiceRpcBinder } from "./engineProtoRpc";

export type EngineProtoThumbnailMethodKey =
  | "getBlobThumbnail"
  | "recordBlobThumbnail"
  | "deleteBlobThumbnail"
  | "clearBlobThumbnails"
  | "listBlobsNeedingThumbnails";

const decodeThumbnailStatus = createEnumDecoder<
  BlobThumbnailStatus,
  EngineBlobThumbnailStatus
>("blob thumbnail status", {
  [BlobThumbnailStatus.READY]: "ready",
  [BlobThumbnailStatus.UNRENDERABLE]: "unrenderable",
  [BlobThumbnailStatus.RETRYABLE]: "retryable",
});

const THUMBNAIL_STATUS_TO_PROTO: Readonly<
  Record<EngineBlobThumbnailStatus, BlobThumbnailStatus>
> = {
  ready: BlobThumbnailStatus.READY,
  retryable: BlobThumbnailStatus.RETRYABLE,
  unrenderable: BlobThumbnailStatus.UNRENDERABLE,
};

function encodeThumbnailStatus(
  status: EngineBlobThumbnailStatus,
): BlobThumbnailStatus {
  return Object.hasOwn(THUMBNAIL_STATUS_TO_PROTO, status)
    ? THUMBNAIL_STATUS_TO_PROTO[status]
    : BlobThumbnailStatus.UNSPECIFIED;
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
