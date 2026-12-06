import {
  computeBlobAccessManifestHash,
  computeBlobContentKeyTargetHash,
  KeyingVerificationError,
} from "@tearleads/crypto";
import type { BlobContentKeyBundleRequest } from "@tearleads/validators/request";
import {
  collectBlobContainerKeks,
  verifiedBlobWrapTargetsFromDocumentProjection,
  wrapBlobContentKey,
} from "../../../data/blobs/attachments/projection";
import type {
  BlobAttachmentApi,
  BlobAttachmentMaterial,
  UploadDocumentAttachmentRequest,
} from "../../../data/blobs/attachments/types";
import { assertDocumentKekPathsCurrent } from "../../../data/documents/shared/containerKek";
import { shouldRetryWithFreshProjection } from "../../../data/documents/shared/projection";
import {
  type ProjectionVerificationOptions,
  projectionVerificationOptions,
} from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { uniqueSortedStrings } from "../../../data/documents/shared/readers";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { resolveBlobMutationWriterProjection } from "../verification/writerProjection";

export type BlobAttachmentAccessMaterial = Omit<
  BlobAttachmentMaterial,
  "encrypted"
>;

export type ResolveBlobAttachmentAccessMaterialInput = {
  readonly apiClient: BlobAttachmentApi;
  readonly bindingId: string;
  readonly blobId: string;
  readonly contentKey: Uint8Array;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly execSql?: ExecSql | undefined;
  readonly expectedOrganizationId?: string | undefined;
  readonly isRemoteSyncBlocked?:
    | ((organizationId: string) => boolean)
    | undefined;
  readonly targetSecretKey: UnwrapSecretKey;
  readonly writerProjection?: UploadDocumentAttachmentRequest["writerProjection"];
} & ProjectionVerificationOptions;

function isStaleUploadProjection(error: unknown): boolean {
  return shouldRetryWithFreshProjection(
    error,
    (message) =>
      message.startsWith("Container writer projection KEK") &&
      message.includes("could not be unwrapped"),
  );
}

async function resolveBlobAttachmentAccessMaterial(
  input: ResolveBlobAttachmentAccessMaterialInput,
): Promise<BlobAttachmentAccessMaterial | null> {
  const resolved = await resolveBlobMutationWriterProjection({
    apiClient: input.apiClient,
    documentId: input.documentId,
    errorLabel: "Blob attachment",
    execSql: input.execSql,
    isRemoteSyncBlocked: input.isRemoteSyncBlocked,
    writerProjection: input.writerProjection,
    ...projectionVerificationOptions(input),
  });
  if (!resolved) {
    return null;
  }
  const { manifestIdentity, writerProjection } = resolved;
  if (
    input.expectedOrganizationId !== undefined &&
    manifestIdentity.organizationId !== input.expectedOrganizationId
  ) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Blob attachment upload document organization changed across projection refresh",
    );
  }

  const targets = verifiedBlobWrapTargetsFromDocumentProjection({
    bindingId: input.bindingId,
    documentId: input.documentId,
    writerProjection,
  });
  assertDocumentKekPathsCurrent(
    writerProjection,
    new Set(targets.map((target) => target.containerId)),
  );
  const knownContainerKeks = await collectBlobContainerKeks({
    execSql: input.execSql,
    secretKey: input.targetSecretKey,
    writerProjection,
    ...projectionVerificationOptions(input),
  });
  const targetHash = await computeBlobContentKeyTargetHash(targets);
  const contentKeyBundle: BlobContentKeyBundleRequest = {
    contentKeyEpoch: input.contentKeyEpoch,
    targetHash,
    targets: await wrapBlobContentKey({
      blobId: input.blobId,
      contentKey: input.contentKey,
      contentKeyEpoch: input.contentKeyEpoch,
      knownContainerKeks,
      targets,
      writerProjection,
    }),
  };
  const blobAccessManifestHash = await computeBlobAccessManifestHash({
    version: 1,
    blobId: input.blobId,
    organizationId: manifestIdentity.organizationId,
    activeBindingIds: [input.bindingId],
    documentManifestHashes: [manifestIdentity.manifestHash],
    linkedContainerManifestHashes: uniqueSortedStrings(
      targets.map((target) => target.containerManifestHash),
    ),
    linkedContainerKeyEpochIds: uniqueSortedStrings(
      targets.map((target) => target.containerKeyEpochId),
    ),
    blobKeyTargetHash: targetHash,
  });

  return {
    blobAccessManifestHash,
    contentKeyBundle,
    manifestIdentity,
    targetHash,
    targets,
    writerProjection,
  };
}

/**
 * Resolves the verified writer projection, container KEK wraps, and access
 * manifest hashes for an attachment bind without touching encrypted ciphertext.
 * Evicts the single document's cached projection and retries once if a cached
 * KEK wrap could not be unwrapped.
 */
export async function resolveBlobAttachmentAccessMaterialWithRetry(
  input: ResolveBlobAttachmentAccessMaterialInput,
): Promise<BlobAttachmentAccessMaterial | null> {
  try {
    return await resolveBlobAttachmentAccessMaterial(input);
  } catch (error) {
    if (
      input.stillCurrent?.() === false ||
      !input.apiClient.evictDocumentWriterProjection ||
      !isStaleUploadProjection(error)
    ) {
      throw error;
    }

    // The attachment binds to this document; only its projection was stale, so
    // evict just it rather than wiping the whole projection cache.
    input.apiClient.evictDocumentWriterProjection(input.documentId);
    return resolveBlobAttachmentAccessMaterial({
      ...input,
      writerProjection: undefined,
    });
  }
}
