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
import { assertDocumentKekPathsCurrent } from "../../documents/shared/containerKek";
import {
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

// Not collectContainerKeksForDocumentSync: the blob upload retry classifier
// keys on the bare "Container writer projection KEK… could not be unwrapped"
// message, which the sync collector would wrap with document-sync context.
async function collectContainerKeks(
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

export async function wrapBlobContentKey(
  input: {
    blobId: string;
    contentKey: Uint8Array;
    contentKeyEpoch: number;
    execSql?: ExecSql | undefined;
    secretKey: UnwrapSecretKey;
    targets: readonly BlobContentKeyTarget[];
    writerProjection: DocumentWriterProjectionResponse;
  } & ProjectionVerificationOptions,
): Promise<BlobContentKeyTargetEnvelopeRequest[]> {
  assertDocumentKekPathsCurrent(
    input.writerProjection,
    new Set(input.targets.map((target) => target.containerId)),
  );
  const verifiedTargets = verifiedDocumentWrapTargets({
    linkedContainerIds: readLinkedContainerIdsFromDocumentManifest(
      input.writerProjection,
    ),
    serverTargets: normalizeDocumentKekTargetResponse(
      input.writerProjection.documentKekTargets,
    ),
    writerProjection: input.writerProjection,
  });
  const publicKeysByTargetKey = new Map(
    verifiedTargets.map((target) => [
      targetKey(target),
      target.containerKeyPublicKey,
    ]),
  );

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
  const keksByEpochId = await collectContainerKeks({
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
