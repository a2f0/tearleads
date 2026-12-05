import {
  type DocumentContentKeyTarget,
  KeyingVerificationError,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import type { BlobContentKeyTargetEnvelopeRequest } from "@tearleads/validators/request";
import type {
  BlobContentKeyBundleResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  assertContainerKeyPublicKeyMatchesSecret,
  assertDocumentKekPathsCurrent,
} from "../../documents/shared/containerKek";
import {
  deriveDocumentTargetWithPublicKeyFromProjection,
  deriveDocumentTargetWithPublicKeyFromPublicPath,
  readLinkedContainerIdsFromDocumentManifest,
  unwrapContainerKekPath,
  unwrapContentKeyTargetForKind,
  verifiedDocumentWrapTargets,
} from "../../documents/shared/projection";
import {
  type ProjectionVerificationOptions,
  projectionVerificationOptions,
} from "../../documents/shared/projection/projectionVerificationOptions";
import {
  assertEqualBytes,
  normalizeDocumentKekTargetResponse,
  targetKey,
} from "../../documents/shared/readers";
import { documentContainerProjections } from "../../keyingProjectionVerification/document/documentContainerProjections";
import type { UnwrapSecretKey } from "../../shared/unwrapSecretKeys";
import type { ExecSql } from "../../sqlite/sqlSchema";
import { sortBlobTargets } from "./readers";
import type { BlobContentKeyTarget, BlobEncryptedBytesHeader } from "./types";

function blobTargetsFor(
  input: { bindingId: string; documentId: string },
  targets: readonly DocumentContentKeyTarget[],
): BlobContentKeyTarget[] {
  return sortBlobTargets(
    targets.map((target) => ({
      bindingId: input.bindingId,
      documentId: input.documentId,
      containerId: target.containerId,
      containerManifestHash: target.containerManifestHash,
      containerKeyEpochId: target.containerKeyEpochId,
      containerKeyEpoch: target.containerKeyEpoch,
    })),
  );
}

/**
 * The targets a blob content key may be wrapped to: the verified current
 * heads of the document's linked containers. The server list only names which
 * containers a bundle must cover.
 */
export function verifiedBlobWrapTargetsFromDocumentProjection(input: {
  bindingId: string;
  documentId: string;
  writerProjection: DocumentWriterProjectionResponse;
}): BlobContentKeyTarget[] {
  return blobTargetsFor(
    input,
    verifiedDocumentWrapTargets({
      linkedContainerIds: readLinkedContainerIdsFromDocumentManifest(
        input.writerProjection,
      ),
      serverTargets: normalizeDocumentKekTargetResponse(
        input.writerProjection.documentKekTargets,
      ),
      writerProjection: input.writerProjection,
    }),
  );
}

// Used by `unwrapBlobContentKey` and blob upload materialization to unwrap
// authorizing container KEKs; keeps the bare "Container writer projection KEK…
// could not be unwrapped" message distinct from document-sync KEK unwrap context.
export async function collectBlobContainerKeks(
  input: {
    execSql?: ExecSql | undefined;
    secretKey: UnwrapSecretKey;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const keksByEpochId = new Map<string, Uint8Array>();

  for (const projection of documentContainerProjections(
    input.writerProjection,
  )) {
    const projectionKeks = await unwrapContainerKekPath({
      execSql: input.execSql,
      projection,
      secretKey: input.secretKey,
      ...projectionVerificationOptions(input),
    });

    for (const [containerKeyEpochId, keyMaterial] of projectionKeks) {
      const existing = keksByEpochId.get(containerKeyEpochId);
      if (existing) {
        assertEqualBytes(
          existing,
          keyMaterial,
          "Blob writer projection contains conflicting container KEKs",
        );
        continue;
      }
      keksByEpochId.set(containerKeyEpochId, keyMaterial);
    }
  }

  return keksByEpochId;
}

/**
 * Wraps a blob content key to each target container's signed ML-KEM-1024
 * public wrapping key. Callers must pass a previously verified
 * `writerProjection` (e.g. from `resolveBlobMutationWriterProjection`).
 */
export async function wrapBlobContentKey(input: {
  readonly blobId: string;
  readonly contentKey: Uint8Array;
  readonly contentKeyEpoch: number;
  readonly knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
  readonly targets: readonly BlobContentKeyTarget[];
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<BlobContentKeyTargetEnvelopeRequest[]> {
  assertDocumentKekPathsCurrent(
    input.writerProjection,
    new Set(input.targets.map((target) => target.containerId)),
  );
  const publicKeysByTargetKey = new Map<string, string>();
  for (const projection of input.writerProjection.authorizingContainerPaths) {
    const verified =
      deriveDocumentTargetWithPublicKeyFromProjection(projection);
    publicKeysByTargetKey.set(
      targetKey(verified),
      verified.containerKeyPublicKey,
    );
  }
  for (const entry of input.writerProjection.linkedContainerPublicPaths ?? []) {
    const verified = deriveDocumentTargetWithPublicKeyFromPublicPath(entry);
    publicKeysByTargetKey.set(
      targetKey(verified),
      verified.containerKeyPublicKey,
    );
  }

  return Promise.all(
    input.targets.map(async (target) => {
      const containerKeyPublicKey = publicKeysByTargetKey.get(
        targetKey(target),
      );
      if (!containerKeyPublicKey) {
        throw new KeyingVerificationError(
          "object_mismatch",
          `Blob target ${target.containerId} epoch ${target.containerKeyEpochId} is not a verified current head`,
        );
      }

      await assertContainerKeyPublicKeyMatchesSecret({
        containerId: target.containerId,
        containerKeyPublicKey,
        keyMaterial: input.knownContainerKeks?.get(target.containerKeyEpochId),
      });

      const wrapped = await wrapContentKeyToContainerPublicKey({
        binding: {
          kind: "Blob",
          objectId: input.blobId,
          contentKeyEpoch: input.contentKeyEpoch,
          containerId: target.containerId,
          containerKeyEpochId: target.containerKeyEpochId,
        },
        containerKeyPublicKey,
        contentKey: input.contentKey,
      });
      return {
        ...target,
        ...wrapped,
      };
    }),
  );
}

async function unwrapBlobContentKeyTarget(input: {
  blobId: string;
  containerKek: Uint8Array;
  contentKeyEpoch: number;
  envelope: BlobContentKeyTargetEnvelopeRequest;
}): Promise<Uint8Array> {
  return unwrapContentKeyTargetForKind({
    containerKek: input.containerKek,
    contentKeyEpoch: input.contentKeyEpoch,
    envelope: input.envelope,
    kind: "Blob",
    objectId: input.blobId,
  });
}

export async function unwrapBlobContentKey(
  input: {
    /** The blob being read; its wraps must be sealed to it. */
    blobId: string;
    contentKeyBundle: BlobContentKeyBundleResponse;
    documentId: string;
    encrypted: BlobEncryptedBytesHeader;
    execSql?: ExecSql | undefined;
    expectedBindingId: string;
    secretKey: UnwrapSecretKey;
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<Uint8Array> {
  const keksByEpochId = await collectBlobContainerKeks({
    execSql: input.execSql,
    secretKey: input.secretKey,
    writerProjection: input.writerProjection,
    ...projectionVerificationOptions(input),
  });
  let contentKey: Uint8Array | null = null;
  const attachmentTargets = input.contentKeyBundle.targets.filter(
    (envelope) =>
      envelope.bindingId === input.expectedBindingId &&
      envelope.documentId === input.documentId,
  );

  if (attachmentTargets.length === 0) {
    throw new Error("Blob content-key bundle is missing attachment target");
  }

  for (const envelope of attachmentTargets) {
    const containerKek = keksByEpochId.get(envelope.containerKeyEpochId);
    if (!containerKek) {
      continue;
    }
    const unwrapped = await unwrapBlobContentKeyTarget({
      blobId: input.blobId,
      containerKek,
      contentKeyEpoch: input.contentKeyBundle.contentKeyEpoch,
      envelope,
    });
    if (contentKey) {
      assertEqualBytes(
        contentKey,
        unwrapped,
        "Blob content-key targets unwrap to conflicting keys",
      );
      continue;
    }
    contentKey = unwrapped;
  }

  if (!contentKey) {
    throw new Error("Blob content key could not be unwrapped");
  }
  return contentKey;
}
