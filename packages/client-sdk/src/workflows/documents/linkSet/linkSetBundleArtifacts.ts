import {
  type DocumentContentKeyTarget,
  normalizeDocumentContentKeyKeyring,
  normalizeDocumentContentKeyPredecessorBridge,
  normalizeSignedDocumentContentKeyBundle,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "@tearleads/crypto";
import type { ContainerManifestRef } from "@tearleads/validators/request";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { sealRotatedDocumentContentKeyBundleArtifacts } from "../../../data/documents/shared/documentDek";
import type { mergeTargetEnvelopes } from "../../../data/documents/shared/projection";
import type {
  DocumentContentKeyBundleArtifacts,
  DocumentCreateAuthor,
  DocumentLinkSetMutationOperation,
} from "../../../data/documents/shared/types";

function carriedBundleArtifactsFromProjection(
  writerProjection: DocumentWriterProjectionResponse,
): DocumentContentKeyBundleArtifacts {
  const { predecessorBridge, sealedKeyring, signedBundle } =
    writerProjection.contentKeyBundle;
  return {
    predecessorBridge:
      predecessorBridge === null
        ? null
        : normalizeDocumentContentKeyPredecessorBridge(predecessorBridge),
    sealedKeyring:
      sealedKeyring === null
        ? null
        : normalizeDocumentContentKeyKeyring(sealedKeyring),
    signedBundle: normalizeSignedDocumentContentKeyBundle(signedBundle),
  };
}

export async function resolveLinkSetBundleArtifacts(input: {
  readonly author: DocumentCreateAuthor;
  readonly authorizingContainerPathRefs: readonly (readonly ContainerManifestRef[])[];
  readonly contentKey?: Uint8Array | undefined;
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyRotated: boolean;
  readonly manifestHash: string;
  readonly operation: DocumentLinkSetMutationOperation;
  readonly organizationId: string;
  readonly priorEntries?:
    | readonly VerifiedDocumentContentKeyKeyringEntry[]
    | undefined;
  readonly providedArtifacts?: DocumentContentKeyBundleArtifacts | undefined;
  readonly signedAt: string;
  readonly targets: readonly DocumentContentKeyTarget[];
  readonly writerProjection: DocumentWriterProjectionResponse;
}): Promise<{
  readonly contentKeyArtifacts: DocumentContentKeyBundleArtifacts;
  readonly contentKeyCommitment: string;
}> {
  if (!input.contentKeyRotated) {
    return {
      contentKeyArtifacts:
        input.providedArtifacts ??
        carriedBundleArtifactsFromProjection(input.writerProjection),
      contentKeyCommitment: input.contentKeyCommitment,
    };
  }
  if (input.providedArtifacts) {
    return {
      contentKeyArtifacts: input.providedArtifacts,
      contentKeyCommitment: input.contentKeyCommitment,
    };
  }
  if (!input.contentKey || !input.priorEntries) {
    throw new Error(
      `Document ${input.operation} rotation requires rotated content key and verified predecessor entries`,
    );
  }
  const sealed = await sealRotatedDocumentContentKeyBundleArtifacts({
    author: input.author,
    authorizingManifestHashes: input.authorizingContainerPathRefs.flatMap(
      (path) => path.map((ref) => ref.manifestHash),
    ),
    documentId: input.writerProjection.documentId,
    linkSetManifestHash: input.manifestHash,
    openingContainerManifestHashes: input.targets.map(
      (target) => target.containerManifestHash,
    ),
    organizationId: input.organizationId,
    priorEntries: input.priorEntries,
    signedAt: input.signedAt,
    successorContentKey: input.contentKey,
    successorEpoch: input.contentKeyEpoch,
  });
  return {
    contentKeyArtifacts: {
      predecessorBridge: sealed.predecessorBridge,
      sealedKeyring: sealed.sealedKeyring,
      signedBundle: sealed.signedBundle,
    },
    contentKeyCommitment: sealed.contentKeyCommitment,
  };
}

export function linkSetContentKeyBundleRequest(input: {
  readonly contentKeyArtifacts: DocumentContentKeyBundleArtifacts;
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyRotated: boolean;
  readonly manifestHash: string;
  readonly targetEnvelopes: ReturnType<typeof mergeTargetEnvelopes>;
  readonly targetHash: string;
}) {
  return {
    contentKeyCommitment: input.contentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    linkSetManifestHash: input.manifestHash,
    ...(input.contentKeyRotated
      ? {
          predecessorBridge: input.contentKeyArtifacts.predecessorBridge,
          sealedKeyring: input.contentKeyArtifacts.sealedKeyring,
          signedBundle: {
            ...input.contentKeyArtifacts.signedBundle,
            authorizingManifestHashes: [
              ...input.contentKeyArtifacts.signedBundle
                .authorizingManifestHashes,
            ],
            openingContainerManifestHashes: [
              ...input.contentKeyArtifacts.signedBundle
                .openingContainerManifestHashes,
            ],
          },
        }
      : {}),
    targetHash: input.targetHash,
    targets: input.targetEnvelopes,
  };
}
