import {
  type AccessEvent,
  bytesToHex,
  computeAccessEventHash,
  computeBlobAccessManifestHash,
  computeWriteHeaderHash,
} from "@tearleads/crypto";
import { emptyVersionVector } from "@tearleads/loro";
import type { BlobAttachmentBindRequest } from "@tearleads/validators/request";
import type {
  AccessManifestBundleWireResponse,
  BlobAttachmentBindResponse,
  BlobAttachmentSummary,
} from "@tearleads/validators/response";
import type {
  BlobAttachmentApi,
  UploadDocumentAttachmentRequest,
} from "../../../src/data/blobs/attachments/types";
import {
  readWriteHeader,
  uniqueSortedStrings,
} from "../../../src/data/documents/shared/readers";

/**
 * The document version an upload test's caller checked its slot at. These
 * tests' APIs never refuse a bind for a newer document.
 */
export const checkedDocumentVersion: UploadDocumentAttachmentRequest["verifiedDocumentVersion"] =
  async () => emptyVersionVector();

const DEFAULT_MULTIPART_EXPIRES_AT = "2099-01-01T00:00:00.000Z";
const DEFAULT_MULTIPART_STAGE_ID = "35069150-b8c1-4052-8003-9780f080aa08";
const DEFAULT_MULTIPART_UPLOAD_ID = "multipart-upload-fixture";

type GetMultipartBlobStage = NonNullable<
  BlobAttachmentApi["getMultipartBlobStage"]
>;
type InitiateMultipartBlobStage = NonNullable<
  BlobAttachmentApi["initiateMultipartBlobStage"]
>;
type UploadMultipartBlobPartBytes = NonNullable<
  BlobAttachmentApi["uploadMultipartBlobPartBytes"]
>;

interface StoredMultipartPart {
  readonly byteLength: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly etag: string;
  readonly partNumber: number;
}

interface MultipartBlobStageFixture {
  readonly getAssembledBytes: () => Uint8Array<ArrayBuffer> | null;
  readonly getMultipartBlobStage: GetMultipartBlobStage;
  readonly initiateMultipartBlobStage: InitiateMultipartBlobStage;
  readonly uploadMultipartBlobPartBytes: UploadMultipartBlobPartBytes;
}

interface MultipartBlobStageFixtureOptions {
  readonly stageId?: string | undefined;
  readonly uploadId?: string | undefined;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return bytesToHex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  );
}

async function copyUploadBytes(
  body: Blob | BufferSource,
): Promise<Uint8Array<ArrayBuffer>> {
  if (body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body.slice(0));
  }

  return Uint8Array.from(
    new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
  );
}

function concatenateParts(
  parts: readonly StoredMultipartPart[],
): Uint8Array<ArrayBuffer> {
  const byteLength = parts.reduce((total, part) => total + part.byteLength, 0);
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part.bytes, offset);
    offset += part.byteLength;
  }

  return bytes;
}

export function createMultipartBlobStageFixture(
  options: MultipartBlobStageFixtureOptions = {},
): MultipartBlobStageFixture {
  const stageId = options.stageId ?? DEFAULT_MULTIPART_STAGE_ID;
  const uploadId = options.uploadId ?? DEFAULT_MULTIPART_UPLOAD_ID;
  const parts = new Map<number, StoredMultipartPart>();
  let initiatedRequest: {
    readonly byteLength: number;
    readonly sha256: string;
    readonly organizationId: string;
  } | null = null;

  const initiateMultipartBlobStage: InitiateMultipartBlobStage = async (
    request,
  ) => {
    if (initiatedRequest !== null) {
      throw new Error("Multipart blob stage fixture is already initiated");
    }
    const { firstParts, ...declared } = request;
    initiatedRequest = declared;

    return {
      ...declared,
      expiresAt: DEFAULT_MULTIPART_EXPIRES_AT,
      partUploads: firstParts.map((part) => ({
        ...part,
        source: {
          expiresAt: DEFAULT_MULTIPART_EXPIRES_AT,
          kind: "signed-url" as const,
          url: `https://storage.test/stages/${stageId}/parts/${part.partNumber}`,
        },
      })),
      stageId,
      uploadId,
      uploadedParts: [],
    };
  };

  const sortedParts = () =>
    [...parts.values()].sort(
      (left, right) => left.partNumber - right.partNumber,
    );

  const getMultipartBlobStage: GetMultipartBlobStage = async (
    requestedStageId,
  ) => {
    if (requestedStageId !== stageId || initiatedRequest === null) {
      return null;
    }

    return {
      ...initiatedRequest,
      // Only an attachment bind completes a stage.
      completed: false,
      expiresAt: DEFAULT_MULTIPART_EXPIRES_AT,
      stageId,
      uploadId,
      uploadedParts: sortedParts().map(({ byteLength, etag, partNumber }) => ({
        byteLength,
        etag,
        partNumber,
      })),
    };
  };

  const uploadMultipartBlobPartBytes: UploadMultipartBlobPartBytes = async (
    requestedStageId,
    partNumber,
    request,
  ) => {
    if (requestedStageId !== stageId || initiatedRequest === null) {
      throw new Error("Multipart blob stage fixture is not initiated");
    }
    if (request.uploadId !== uploadId) {
      throw new Error("Multipart blob stage fixture upload id mismatch");
    }
    const bytes = await copyUploadBytes(request.encryptedBytes);
    if (bytes.byteLength !== request.byteLength) {
      throw new Error("Multipart blob part byteLength mismatch");
    }
    const partSha256 = await sha256Hex(bytes);
    if (partSha256 !== request.sha256) {
      throw new Error("Multipart blob part sha256 mismatch");
    }
    const etag = `fixture-etag-${partNumber}-${partSha256}`;
    const part = {
      byteLength: bytes.byteLength,
      bytes,
      etag,
      partNumber,
    } satisfies StoredMultipartPart;
    parts.set(partNumber, part);

    return {
      part: { byteLength: part.byteLength, etag, partNumber },
      stageId,
      uploadId,
    };
  };

  // What a bind assembles: every uploaded part in part-number order, once the
  // declared object is fully uploaded.
  const getAssembledBytes = (): Uint8Array<ArrayBuffer> | null => {
    if (initiatedRequest === null) return null;
    const assembled = concatenateParts(sortedParts());
    return assembled.byteLength === initiatedRequest.byteLength
      ? assembled
      : null;
  };

  return {
    getAssembledBytes,
    getMultipartBlobStage,
    initiateMultipartBlobStage,
    uploadMultipartBlobPartBytes,
  };
}

/**
 * A bind acknowledgement plus the listing entry it commits, so a mock server
 * can return the response and list the binding afterwards.
 */
export type BlobAttachmentBindFixture = BlobAttachmentBindResponse &
  BlobAttachmentSummary;

export async function createBlobAttachmentBindResponse(input: {
  readonly blobId: string;
  readonly documentManifest: AccessManifestBundleWireResponse;
  readonly request: BlobAttachmentBindRequest;
}): Promise<BlobAttachmentBindFixture> {
  const body = input.request.body as Record<string, unknown>;
  const bindingId = String(Reflect.get(body, "bindingId"));
  const documentId = String(Reflect.get(body, "documentId"));
  const slotId = String(Reflect.get(body, "slotId"));
  const organizationId = String(
    Reflect.get(input.documentManifest.state, "organizationId"),
  );
  const targets = input.request.contentKeyBundle.targets.map((target) => ({
    bindingId: target.bindingId,
    containerId: target.containerId,
    containerKeyEpoch: target.containerKeyEpoch,
    containerKeyEpochId: target.containerKeyEpochId,
    containerManifestHash: target.containerManifestHash,
    documentId: target.documentId,
  }));
  const linkedContainerManifestHashes = uniqueSortedStrings(
    targets.map((target) => target.containerManifestHash),
  );
  const linkedContainerKeyEpochIds = uniqueSortedStrings(
    targets.map((target) => target.containerKeyEpochId),
  );
  const blobAccessManifestHash = await computeBlobAccessManifestHash({
    version: 1,
    activeBindingIds: [bindingId],
    blobId: input.blobId,
    blobKeyTargetHash: input.request.contentKeyBundle.targetHash,
    documentManifestHashes: [input.documentManifest.manifestHash],
    linkedContainerKeyEpochIds,
    linkedContainerManifestHashes,
    organizationId,
  });
  const stagedWriteHeader = input.request.stagedBlob?.writeHeader;
  if (!stagedWriteHeader)
    throw new Error("Upload fixture requires a staged write header");

  const eventHash = await computeAccessEventHash(
    input.request.event as unknown as AccessEvent,
  );
  return {
    bindingEvent: {
      body: input.request.body,
      event: input.request.event,
      eventHash,
    },
    bindingId,
    blobAccessManifestHash,
    blobKeyTargetHash: input.request.contentKeyBundle.targetHash,
    contentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
    eventHash,
    blobId: input.blobId,
    documentId,
    documentManifestHash: input.documentManifest.manifestHash,
    previousBindingId:
      typeof Reflect.get(body, "expectedBindingId") === "string"
        ? String(Reflect.get(body, "expectedBindingId"))
        : null,
    slotId,
    blobKekTargets: {
      activeBindingIds: [bindingId],
      blobAccessManifestHash,
      blobId: input.blobId,
      blobKeyTargetHash: input.request.contentKeyBundle.targetHash,
      documentManifestHashes: [input.documentManifest.manifestHash],
      linkedContainerKeyEpochIds,
      linkedContainerManifestHashes,
      organizationId,
      targets,
    },
    writeAuthorization: {
      activeBindingIds: [bindingId],
      blobAccessManifestHash,
      blobId: input.blobId,
      blobKeyTargetHash: input.request.contentKeyBundle.targetHash,
      documentManifestHashes: [input.documentManifest.manifestHash],
      linkedContainerKeyEpochIds,
      linkedContainerManifestHashes,
      organizationId,
      targets,
    },
    contentKeyBundle: {
      blobId: input.blobId,
      ...input.request.contentKeyBundle,
    },
    writeHeader: stagedWriteHeader,
    writeHeaderHash: await computeWriteHeaderHash(
      readWriteHeader(stagedWriteHeader, "Staged blob write header"),
    ),
  };
}
