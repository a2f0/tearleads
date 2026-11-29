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

function readLinkSetEventType(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const eventType = Reflect.get(body, "eventType");
  return typeof eventType === "string" ? eventType : null;
}

/**
 * Extracts signed target tuples from the verified current head manifest's
 * `blobRewraps` (when the head event is a `document.link` or `document.unlink`
 * covering this blob at its current epoch), plus the set of containers covered
 * by that head rewrap so older write-time tuples cannot roll them back.
 */
function collectHeadRewrapAnchors(input: {
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly binding: BlobAttachmentSummary;
  readonly writerProjection: DocumentWriterProjectionResponse | undefined;
}): {
  readonly headRewrappedContainerIds: Set<string>;
  readonly headRewrapKeys: Set<string>;
} {
  const headRewrappedContainerIds = new Set<string>();
  const headRewrapKeys = new Set<string>();
  const headBundle = input.writerProjection?.documentManifest;
  const verifiedHead = headBundle
    ? input.authorization.documentManifestByHash.get(headBundle.manifestHash)
    : undefined;
  if (
    !headBundle ||
    !verifiedHead ||
    headBundle.event.eventHash !== verifiedHead.state.eventHash
  ) {
    return { headRewrappedContainerIds, headRewrapKeys };
  }
  const eventType = readLinkSetEventType(headBundle.event.body);
  if (eventType !== "document.link" && eventType !== "document.unlink") {
    return { headRewrappedContainerIds, headRewrapKeys };
  }
  const body = normalizeDocumentAccessEventBody(
    readKeyingCanonicalJson(
      headBundle.event.body,
      "Verified document link-set event body",
    ),
  );
  for (const rewrap of body.blobRewraps) {
    if (
      rewrap.blobId !== input.binding.blobId ||
      rewrap.contentKeyEpoch !== input.binding.contentKeyBundle.contentKeyEpoch
    ) {
      continue;
    }
    for (const target of rewrap.targets) {
      headRewrappedContainerIds.add(target.containerId);
      headRewrapKeys.add(targetTupleKey(target));
    }
  }
  return { headRewrappedContainerIds, headRewrapKeys };
}

/**
 * Collects current signed target tuples: the verified head manifest's
 * `blobRewraps`, plus the verified write header only for containers that no
 * later head rewrap has already replaced. Historical link-set events and
 * unsigned server claims (`documentKekTargets`) are never consulted, so a
 * dishonest server cannot roll back an inaccessible sibling wrap (or an
 * omitted accessible container) to an older pre-rotation tuple.
 */
function collectCurrentSignedTargetTupleKeys(input: {
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly binding: BlobAttachmentSummary;
  readonly verifiedWriteTargets: VerifiedBlobKekTargets | undefined;
  readonly writerProjection: DocumentWriterProjectionResponse | undefined;
}): Set<string> {
  const { headRewrappedContainerIds, headRewrapKeys } =
    collectHeadRewrapAnchors(input);
  const keys = new Set(headRewrapKeys);
  const { binding, verifiedWriteTargets } = input;
  if (verifiedWriteTargets && verifiedWriteTargets.blobId === binding.blobId) {
    for (const target of verifiedWriteTargets.targets) {
      if (!headRewrappedContainerIds.has(target.containerId)) {
        keys.add(targetTupleKey(target));
      }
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
 * Whether a binding has at least one linked, inaccessible sibling wrap target
 * whose manifest is absent from `authorization.containerPathByManifestHash`
 * and not already anchored by the verified head manifest's `blobRewraps`.
 * Callers such as relink retention can lazily verify the write header only
 * when this returns true.
 */
export function needsWriteHeaderAnchorForBlobWrapScope(input: {
  readonly authorization: DocumentWriterProjectionAuthorization;
  readonly binding: BlobAttachmentSummary;
  readonly documentId: string;
  readonly writerProjection: DocumentWriterProjectionResponse;
}): boolean {
  const verifiedDocManifest = input.authorization.documentManifestByHash.get(
    input.writerProjection.documentManifest.manifestHash,
  );
  if (!verifiedDocManifest) return false;
  const linked = new Set(verifiedDocManifest.state.linkedContainerIds);
  const accessible = new Set(
    input.writerProjection.authorizingContainerPaths.map(
      (projection) => projection.containerId,
    ),
  );
  const { headRewrappedContainerIds, headRewrapKeys } =
    collectHeadRewrapAnchors(input);
  return input.binding.contentKeyBundle.targets.some(
    (target) =>
      target.bindingId === input.binding.bindingId &&
      target.documentId === input.documentId &&
      !input.authorization.containerPathByManifestHash.has(
        target.containerManifestHash,
      ) &&
      linked.has(target.containerId) &&
      !accessible.has(target.containerId) &&
      !headRewrappedContainerIds.has(target.containerId) &&
      !headRewrapKeys.has(targetTupleKey(target)),
  );
}

/**
 * Every retained wrap accessible to this reader must name a KEK committed by
 * verified container history. An inaccessible sibling container linked by the
 * document's verified link-set head cannot be served to this reader after an
 * independent recite or rotation, so its opaque retained wrap is accepted only
 * when cryptographically anchored to the verified head manifest's `blobRewraps`
 * (or the blob's verified signed write header while no head rewrap names that
 * container), alongside at least one directly verified container path.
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
    signedTargetKeys ??= collectCurrentSignedTargetTupleKeys({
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
