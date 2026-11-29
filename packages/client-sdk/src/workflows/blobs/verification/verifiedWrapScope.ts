import { KeyingVerificationError } from "@tearleads/crypto";
import type {
  BlobAttachmentSummary,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { normalizeDocumentKekTargetResponse } from "../../../data/documents/shared/readers";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";

function isVerifiedInaccessibleSiblingTarget(input: {
  readonly accessibleContainerIds: ReadonlySet<string>;
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly linkedContainerIds: ReadonlySet<string> | null;
  readonly target: BlobAttachmentSummary["contentKeyBundle"]["targets"][number];
  readonly writerProjection: DocumentWriterProjectionResponse | undefined;
}): boolean {
  const { target, linkedContainerIds, writerProjection } = input;
  if (
    !linkedContainerIds ||
    input.accessibleContainerIds.has(target.containerId)
  ) {
    return false;
  }
  if (!linkedContainerIds.has(target.containerId)) {
    const everLinked = [
      ...input.authorization.documentManifestByHash.values(),
    ].some((manifest) =>
      manifest.state.linkedContainerIds.includes(target.containerId),
    );
    if (!everLinked) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "Blob wrapped target is not linked to this document",
      );
    }
    return false;
  }
  const declared = writerProjection
    ? normalizeDocumentKekTargetResponse(
        writerProjection.documentKekTargets,
      ).find((entry) => entry.containerId === target.containerId)
    : undefined;
  if (
    declared &&
    declared.containerManifestHash === target.containerManifestHash &&
    declared.containerKeyEpochId === target.containerKeyEpochId &&
    declared.containerKeyEpoch === target.containerKeyEpoch
  ) {
    return true;
  }
  for (const path of input.authorization.containerPathByManifestHash.values()) {
    const leaf = path.at(-1);
    if (
      leaf &&
      leaf.state.containerId === target.containerId &&
      leaf.state.containerKeyEpochId === target.containerKeyEpochId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Every retained wrap accessible to this reader must name a KEK committed by
 * verified container history. An inaccessible sibling container linked by the
 * document's verified link-set manifest cannot be served to this reader after
 * an independent recite or rotation, so its opaque retained wrap is accepted
 * when matched to the verified link-set and projection targets alongside at
 * least one directly verified target path.
 */
export function assertBlobWrapScopeVerified(input: {
  authorization: DocumentWriterProjectionAuthorization;
  binding: BlobAttachmentSummary;
  documentId: string;
  writerProjection?: DocumentWriterProjectionResponse | undefined;
}): void {
  const targets = input.binding.contentKeyBundle.targets.filter(
    (target) =>
      target.bindingId === input.binding.bindingId &&
      target.documentId === input.documentId,
  );
  if (targets.length === 0)
    throw new KeyingVerificationError(
      "object_mismatch",
      "Blob bundle lacks its attachment target",
    );
  const accessibleContainerIds = new Set(
    (input.writerProjection?.authorizingContainerPaths ?? []).map(
      (projection) => projection.containerId,
    ),
  );
  const verifiedDocManifest = input.writerProjection
    ? input.authorization.documentManifestByHash.get(
        input.writerProjection.documentManifest.manifestHash,
      )
    : undefined;
  const linkedContainerIds = verifiedDocManifest
    ? new Set(verifiedDocManifest.state.linkedContainerIds)
    : null;
  let verifiedCount = 0;
  for (const target of targets) {
    const path = input.authorization.containerPathByManifestHash.get(
      target.containerManifestHash,
    );
    const manifest = path?.at(-1);
    if (manifest) {
      if (
        manifest.state.containerId !== target.containerId ||
        manifest.state.containerKeyEpochId !== target.containerKeyEpochId
      ) {
        throw new KeyingVerificationError(
          "object_mismatch",
          "Blob wrapped target differs from verified container history",
        );
      }
      verifiedCount += 1;
      continue;
    }
    if (
      !isVerifiedInaccessibleSiblingTarget({
        accessibleContainerIds,
        authorization: input.authorization,
        linkedContainerIds,
        target,
        writerProjection: input.writerProjection,
      })
    ) {
      throw new ProjectionDependencyUnavailableError(
        "Blob wrapped-target manifest is unavailable",
      );
    }
  }
  if (verifiedCount === 0) {
    throw new ProjectionDependencyUnavailableError(
      "Blob wrapped-target manifest is unavailable",
    );
  }
}
