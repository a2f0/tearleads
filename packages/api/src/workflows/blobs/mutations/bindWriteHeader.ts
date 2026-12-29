import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { blobContentMetadataHash, verifyWriteHeader } from "@tearleads/crypto";
import { listBlobContentWriteHeaders } from "../../../access/read/blobContentKeyStore";
import { storeBlobContentWriteHeader } from "../../../access/write/blobContentKeyStore";
import type { AttachmentAuthorizationProof } from "./authorization";
import {
  type ResolvedBlobKekTargets,
  readWriteHeader,
  toBlobWriteAuthorization,
  verifiedBlobKekTargetsFromResolved,
} from "./records";
import {
  type BindBlobAttachmentInput,
  BlobMutationError,
  type PrevalidatedMultipartBlobStage,
} from "./types";

export async function verifyAndStoreStagedBlobWriteHeader(input: {
  readonly blobId: string;
  readonly blobKekTargets: ResolvedBlobKekTargets;
  readonly proof: AttachmentAuthorizationProof;
  readonly request: BindBlobAttachmentInput["request"];
  readonly signingPublicKey: Uint8Array;
  readonly stagedBlob: Pick<
    PrevalidatedMultipartBlobStage,
    "sha256" | "envelopeHeader"
  > | null;
  readonly userId: string;
  readonly executor: DatabaseTransaction;
}): Promise<string | undefined> {
  if (!input.request.stagedBlob) {
    return undefined;
  }
  if (!input.stagedBlob) {
    throw new BlobMutationError("Blob stage is required", 400);
  }

  const header = readWriteHeader(
    input.request.stagedBlob.writeHeader,
    "Blob write header",
  );
  if (
    header.writerUserId !== input.userId ||
    header.contentKeyEpoch !== input.request.contentKeyBundle.contentKeyEpoch ||
    header.contentRecordId !== input.blobId
  ) {
    throw new BlobMutationError(
      "Blob write header does not match request",
      400,
    );
  }
  if (header.ciphertextHash !== input.stagedBlob.sha256) {
    throw new BlobMutationError(
      "Blob write header ciphertext hash does not match staged bytes",
      409,
    );
  }

  const verified = await verifyWriteHeader({
    blobAuthorization: {
      authorizingContainerPaths: input.proof.authorizingContainerPaths,
      blobKekTargets: verifiedBlobKekTargetsFromResolved(input.blobKekTargets),
      principalPolicies: input.proof.principalPolicies,
    },
    expectedAccessManifestHash: input.blobKekTargets.blobAccessManifestHash,
    expectedObject: {
      objectKind: "blob",
      objectId: input.blobId,
      organizationId: input.blobKekTargets.organizationId,
    },
    expectedTargetHash: input.blobKekTargets.blobKeyTargetHash,
    header,
    writerPublicKey: input.signingPublicKey,
  });
  if (!verified.ok) {
    throw verified.error;
  }

  const envelope = input.stagedBlob.envelopeHeader;
  if (
    envelope.blobId !== header.objectId ||
    envelope.contentKeyEpoch !== header.contentKeyEpoch ||
    envelope.contentRecordId !== header.contentRecordId ||
    envelope.metadataHash !== header.metadataHash ||
    envelope.nonceDomainHash !== header.nonceDomainHash
  ) {
    throw new BlobMutationError(
      "Blob encrypted envelope does not match its signed write header",
      400,
    );
  }

  if (envelope.metadataHash !== (await blobContentMetadataHash(envelope))) {
    throw new BlobMutationError(
      "Blob encrypted envelope metadata hash is invalid",
      400,
    );
  }

  await storeBlobContentWriteHeader(
    {
      authorization: toBlobWriteAuthorization(input.blobKekTargets),
      blobId: input.blobId,
      header: verified.value.header,
      headerHash: verified.value.headerHash,
      recordId: input.blobId,
    },
    input.executor,
  );

  return verified.value.headerHash;
}

export async function requireBlobWriteHeader(
  blobId: string,
  executor: DatabaseTransaction,
) {
  const stored = (await listBlobContentWriteHeaders([blobId], executor)).get(
    blobId,
  );
  if (!stored) {
    throw new BlobMutationError("Blob write header is missing", 409);
  }
  return stored;
}
