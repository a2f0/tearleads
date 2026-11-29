import {
  type BlobContentKeyTarget,
  KeyingVerificationError,
  normalizeDocumentAccessEventBody,
  readKeyingCanonicalJson,
  type VerifiedBlobKekTargets,
} from "@tearleads/crypto";
import type {
  BlobAttachmentSummary,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import type { DocumentWriterProjectionAuthorization } from "../../../data/keyingProjectionVerification";
import { ProjectionDependencyUnavailableError } from "../../../data/shared/dependencyUnavailable";

function targetTupleKey(target: BlobContentKeyTarget): string {
  return [
    target.bindingId,
    target.documentId,
    target.containerId,
    target.containerManifestHash,
    target.containerKeyEpochId,
    String(target.containerKeyEpoch),
  ].join(":");
}

function addSignedBundleRewrapTargetKeys(
  bundle: DocumentWriterProjectionResponse["documentManifest"],
  binding: BlobAttachmentSummary,
  keys: Set<string>,
): void {
  try {
    const body = normalizeDocumentAccessEventBody(
      readKeyingCanonicalJson(
        bundle.event.body,
        "Verified document link-set event body",
      ),
    );
    for (const rewrap of body.blobRewraps) {
      if (
        rewrap.blobId !== binding.blobId ||
        rewrap.contentKeyEpoch !== binding.contentKeyBundle.contentKeyEpoch
      ) {
        continue;
      }
      for (const target of rewrap.targets) {
        keys.add(targetTupleKey(target));
      }
    }
  } catch {
    // Non-link-set or unparseable body contributes no signed rewrap tuples.
  }
}

/**
 * Collects exact blob-wrap target tuples cryptographically committed by either
 * (a) a verified signed `document.link`/`document.unlink` event's `blobRewraps`
 * in the verified document manifest chain, or (b) the blob's verified signed
 * write header (`verifiedWriteTargets`). Never reads unsigned server claims
 * such as `writerProjection.documentKekTargets`.
 */
function collectSignedTargetTupleKeys(input: {
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly binding: BlobAttachmentSummary;
  readonly verifiedWriteTargets: VerifiedBlobKekTargets | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse | undefined;
}): Set<string> {
  const keys = new Set<string>();
  const { binding, verifiedWriteTargets, writerProjection } = input;
  if (verifiedWriteTargets && verifiedWriteTargets.blobId === binding.blobId) {
    for (const target of verifiedWriteTargets.targets) {
      keys.add(targetTupleKey(target));
    }
  }
  if (!writerProjection) return keys;
  const bundles = [
    writerProjection.documentManifest,
    ...writerProjection.documentManifestHistory,
  ];
  for (const bundle of bundles) {
    if (input.authorization.documentManifestByHash.has(bundle.manifestHash)) {
      addSignedBundleRewrapTargetKeys(bundle, binding, keys);
    }
  }
  return keys;
}

function isSignedInaccessibleSiblingTarget(input: {
  readonly accessibleContainerIds: ReadonlySet<string>;
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly linkedContainerIds: ReadonlySet<string> | null;
  readonly signedTargetKeys: ReadonlySet<string>;
  readonly target: BlobContentKeyTarget;
}): boolean {
  const { target, linkedContainerIds } = input;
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
  return input.signedTargetKeys.has(targetTupleKey(target));
}

/**
 * Every retained wrap accessible to this reader must name a KEK committed by
 * verified container history. An inaccessible sibling container linked by the
 * document's verified link-set head cannot be served to this reader after an
 * independent recite or rotation, so its opaque retained wrap is accepted only
 * when cryptographically anchored to signed `document.link`/`document.unlink`
 * `blobRewraps` or the blob's verified signed write header, alongside at least
 * one directly verified container path.
 */
export function assertBlobWrapScopeVerified(input: {
  authorization: DocumentWriterProjectionAuthorization;
  binding: BlobAttachmentSummary;
  documentId: string;
  verifiedWriteTargets?: VerifiedBlobKekTargets | undefined;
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
  let signedTargetKeys: Set<string> | undefined;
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
    signedTargetKeys ??= collectSignedTargetTupleKeys({
      authorization: input.authorization,
      binding: input.binding,
      verifiedWriteTargets: input.verifiedWriteTargets,
      writerProjection: input.writerProjection,
    });
    if (
      !isSignedInaccessibleSiblingTarget({
        accessibleContainerIds,
        authorization: input.authorization,
        linkedContainerIds,
        signedTargetKeys,
        target,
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
