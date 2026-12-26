import type { BlobDownloadResponse } from "@tearleads/validators/operation";
import {
  BLOB_BYTES_ERROR_CODES,
  type BlobBytesErrorCode,
} from "@tearleads/validators/response";
import type { BlobObjectReadStream } from "../../adapters/blobObjectStore";
import { resolveRecoverableDocumentBlobAccess } from "../../workflows/blobs/recoverableAttachmentAccess";
import {
  KeyingReadAccessError,
  type ReadableBlobRow,
  resolveReadableBlobAccess,
} from "../../workflows/keyingReadAccess";
import type { ApiServiceRuntime } from "../runtime";

interface GetBlobInput {
  blobId: string;
  userId: string;
}

interface GetRecoverableDocumentBlobInput {
  blobId: string;
  documentId: string;
  userId: string;
}

interface BlobBytesResponse {
  readonly byteLength: number;
  readonly blobId: string;
  readonly encryptedBytes: BlobObjectReadStream;
  readonly sha256: string;
}

export class GetBlobError extends Error {
  constructor(
    message: string,
    readonly status: 403 | 404 | 409,
    readonly code?: BlobBytesErrorCode | undefined,
  ) {
    super(message);
  }
}

async function loadReadableBlobRow(
  runtime: ApiServiceRuntime,
  input: GetBlobInput,
): Promise<ReadableBlobRow> {
  let row: ReadableBlobRow | null;
  try {
    // The blob row is read with its bindings, before access resolves.
    row = await resolveReadableBlobAccess({
      blobId: input.blobId,
      executor: runtime.db,
      userId: input.userId,
    });
  } catch (error) {
    if (error instanceof KeyingReadAccessError) {
      throw new GetBlobError(error.message, error.status);
    }
    throw error;
  }

  if (!row) {
    throw new GetBlobError("Blob not found", 404);
  }

  return row;
}

async function loadRecoverableDocumentBlobRow(
  runtime: ApiServiceRuntime,
  input: GetRecoverableDocumentBlobInput,
): Promise<ReadableBlobRow> {
  try {
    return await resolveRecoverableDocumentBlobAccess({
      blobId: input.blobId,
      documentId: input.documentId,
      executor: runtime.db,
      userId: input.userId,
    });
  } catch (error) {
    if (error instanceof KeyingReadAccessError) {
      throw new GetBlobError(error.message, error.status);
    }
    throw error;
  }
}

async function loadBlobBytesForRow(
  runtime: ApiServiceRuntime,
  row: ReadableBlobRow,
): Promise<BlobBytesResponse> {
  const encryptedBytes = await runtime.blobObjectStore.getObjectStream(
    row.storageKey,
  );
  if (encryptedBytes === null) {
    throw new GetBlobError(
      "Blob bytes not found",
      409,
      BLOB_BYTES_ERROR_CODES.blobBytesMissing,
    );
  }

  return {
    byteLength: row.byteLength,
    blobId: row.blobId,
    encryptedBytes,
    sha256: row.sha256,
  };
}

async function buildBlobDownloadForRow(
  runtime: ApiServiceRuntime,
  row: ReadableBlobRow,
): Promise<BlobDownloadResponse> {
  const createDownloadUrl = runtime.blobObjectStore.createDownloadUrl;
  const source: BlobDownloadResponse["source"] = createDownloadUrl
    ? {
        kind: "signed-url",
        ...(await createDownloadUrl({ key: row.storageKey, expiresIn: 300 })),
      }
    : { kind: "api" };
  return {
    blobId: row.blobId,
    byteLength: row.byteLength,
    sha256: row.sha256,
    source,
  };
}

export async function getBlobBytes(
  runtime: ApiServiceRuntime,
  input: GetBlobInput,
): Promise<BlobBytesResponse> {
  return loadBlobBytesForRow(
    runtime,
    await loadReadableBlobRow(runtime, input),
  );
}

export async function getBlobDownload(
  runtime: ApiServiceRuntime,
  input: GetBlobInput,
): Promise<BlobDownloadResponse> {
  // Resolve access before signing, and take the object key only from storage.
  return buildBlobDownloadForRow(
    runtime,
    await loadReadableBlobRow(runtime, input),
  );
}

export async function getRecoverableDocumentAttachmentBytes(
  runtime: ApiServiceRuntime,
  input: GetRecoverableDocumentBlobInput,
): Promise<BlobBytesResponse> {
  return loadBlobBytesForRow(
    runtime,
    await loadRecoverableDocumentBlobRow(runtime, input),
  );
}

export async function getRecoverableDocumentAttachmentDownload(
  runtime: ApiServiceRuntime,
  input: GetRecoverableDocumentBlobInput,
): Promise<BlobDownloadResponse> {
  return buildBlobDownloadForRow(
    runtime,
    await loadRecoverableDocumentBlobRow(runtime, input),
  );
}
