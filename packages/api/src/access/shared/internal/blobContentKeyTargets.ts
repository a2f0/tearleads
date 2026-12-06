import {
  type BlobContentKeyTarget,
  computeBlobContentKeyTargetHash,
  type KeyingCanonicalJson,
} from "@tearleads/crypto";
import type { resolveCurrentBlobKekTargets } from "./blobKekTargets";
import { createContentKeyTargetPolicy } from "./contentKeyTargetPolicy";

export type CurrentBlobKekTargets = Awaited<
  ReturnType<typeof resolveCurrentBlobKekTargets>
>;

export interface BlobContentKeyTargetEnvelope extends BlobContentKeyTarget {
  readonly wrappedKey: string;
  readonly wrappingMetadata: KeyingCanonicalJson;
}

export interface StoredBlobContentKeyBundle {
  readonly blobId: string;
  readonly contentKeyEpoch: number;
  readonly targetHash: string;
  readonly targets: readonly BlobContentKeyTargetEnvelope[];
}

export interface StoredBlobContentKeyBundleWithTargets
  extends StoredBlobContentKeyBundle {
  readonly currentTargets: CurrentBlobKekTargets;
}

export class BlobContentKeyBundleError extends Error {
  readonly code?: "targets_mismatch";

  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
    code?: "targets_mismatch",
  ) {
    super(message);
    this.name = "BlobContentKeyBundleError";
    if (code !== undefined) this.code = code;
  }
}

export function targetKey(target: BlobContentKeyTarget) {
  return `${target.bindingId}:${target.documentId}:${target.containerId}`;
}

function toTargetFields(
  envelope: BlobContentKeyTargetEnvelope,
): BlobContentKeyTarget {
  return {
    bindingId: envelope.bindingId,
    documentId: envelope.documentId,
    containerId: envelope.containerId,
    containerManifestHash: envelope.containerManifestHash,
    containerKeyEpochId: envelope.containerKeyEpochId,
    containerKeyEpoch: envelope.containerKeyEpoch,
  };
}

const contentKeyTargetPolicy = createContentKeyTargetPolicy<
  BlobContentKeyTarget,
  BlobContentKeyTargetEnvelope,
  CurrentBlobKekTargets
>({
  computeTargetHash: computeBlobContentKeyTargetHash,
  createError: (message, status) =>
    new BlobContentKeyBundleError(message, status),
  createTargetsMismatchError: () =>
    new BlobContentKeyBundleError(
      "Blob content-key targets do not match current KEK targets",
      409,
      "targets_mismatch",
    ),
  envelopeKind: "Blob",
  messages: {
    duplicateTargets: "Blob content-key targets contain duplicates",
    hashMismatch: "Blob content-key target hash mismatch",
    invalidEpoch: "Blob content key epoch must be a positive integer",
    missingWrappedMaterial:
      "Blob content-key target is missing wrapped key material",
    targetsMismatch:
      "Blob content-key targets do not match current KEK targets",
  },
  targetIdentityEqual: (left, right) =>
    left.bindingId === right.bindingId &&
    left.documentId === right.documentId &&
    left.containerId === right.containerId,
  targetKey,
  toTargetFields,
});

export const {
  assertTargetHashMatches,
  ensurePositiveContentKeyEpoch,
  sortTargetEnvelopes,
  targetEnvelopeEqual,
  targetEnvelopeMaterialEqual,
  targetKeyMaterialEqual,
} = contentKeyTargetPolicy;

// Blobs have no read-side counterpart to this: a blob content-key bundle is
// projected through its attachment bindings, which assert currency
// themselves, so nothing reads a stored target set back through this policy.
export function assertSubmittedTargetsMatchCurrent(input: {
  readonly currentTargets: CurrentBlobKekTargets;
  readonly targets: readonly BlobContentKeyTargetEnvelope[];
}): void {
  contentKeyTargetPolicy.assertSubmittedTargetsMatchCurrent(input);
}
