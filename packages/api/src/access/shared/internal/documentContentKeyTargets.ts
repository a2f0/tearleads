import {
  computeDocumentContentKeyTargetHash,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  type DocumentContentKeyTarget,
  type KeyingCanonicalJson,
  type SignedDocumentContentKeyBundle,
} from "@tearleads/crypto";
import type {
  DocumentSyncContentKeyEpochAheadErrorCode,
  DocumentSyncErrorCode,
} from "@tearleads/validators/response";
import { MAX_DOCUMENT_CONTENT_KEY_EPOCH } from "@tearleads/validators/util";
import { createContentKeyTargetPolicy } from "./contentKeyTargetPolicy";
import type { ResolvedDocumentKekTargets } from "./documentKekTargets";

export type CurrentDocumentKekTargets = ResolvedDocumentKekTargets;

export interface DocumentContentKeyTargetEnvelope
  extends DocumentContentKeyTarget {
  readonly wrappedKey: string;
  readonly wrappingMetadata: KeyingCanonicalJson;
}

export interface StoredDocumentContentKeyBundle {
  readonly bundleHash: string;
  readonly documentId: string;
  /**
   * The epoch's content-key commitment, fixed by the bundle that opened it:
   * a link must repeat it and every update of the epoch must carry it.
   */
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly linkSetManifestHash: string;
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
  readonly signedBundle: SignedDocumentContentKeyBundle;
  readonly targetHash: string;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}

export interface StoredDocumentContentKeyBundleWithTargets
  extends StoredDocumentContentKeyBundle {
  readonly currentTargets: CurrentDocumentKekTargets;
  readonly epochCreated?: boolean | undefined;
}

export class DocumentContentKeyBundleError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
    readonly code?:
      | DocumentSyncContentKeyEpochAheadErrorCode
      | DocumentSyncErrorCode
      | undefined,
  ) {
    super(message);
    this.name = "DocumentContentKeyBundleError";
  }
}

function toTargetFields(
  envelope: DocumentContentKeyTargetEnvelope,
): DocumentContentKeyTarget {
  return {
    containerId: envelope.containerId,
    containerManifestHash: envelope.containerManifestHash,
    containerKeyEpochId: envelope.containerKeyEpochId,
    containerKeyEpoch: envelope.containerKeyEpoch,
  };
}

const contentKeyTargetPolicy = createContentKeyTargetPolicy<
  DocumentContentKeyTarget,
  DocumentContentKeyTargetEnvelope,
  CurrentDocumentKekTargets
>({
  computeTargetHash: computeDocumentContentKeyTargetHash,
  createError: (message, status) =>
    new DocumentContentKeyBundleError(message, status),
  envelopeKind: "Document",
  messages: {
    duplicateTargets:
      "Document content-key targets contain duplicate containers",
    hashMismatch: "Document content-key target hash mismatch",
    invalidEpoch: "Document content key epoch must be a positive integer",
    missingWrappedMaterial:
      "Document content-key target is missing wrapped key material",
    targetsMismatch:
      "Document content-key targets do not match current KEK targets",
  },
  targetIdentityEqual: (left, right) => left.containerId === right.containerId,
  targetKey: (target) => target.containerId,
  toTargetFields,
});

export const {
  assertTargetHashMatches,
  sortTargetEnvelopes,
  targetEnvelopeEqual,
  targetEnvelopeMaterialEqual,
  targetKeyMaterialEqual,
} = contentKeyTargetPolicy;

export function ensurePositiveContentKeyEpoch(contentKeyEpoch: number): void {
  contentKeyTargetPolicy.ensurePositiveContentKeyEpoch(contentKeyEpoch);
  if (contentKeyEpoch > MAX_DOCUMENT_CONTENT_KEY_EPOCH) {
    throw new DocumentContentKeyBundleError(
      `Document content key epoch exceeds MAX_DOCUMENT_CONTENT_KEY_EPOCH (${MAX_DOCUMENT_CONTENT_KEY_EPOCH})`,
      400,
    );
  }
}

export function assertStoredTargetsMatchCurrent(input: {
  readonly currentTargets: CurrentDocumentKekTargets;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}): void {
  contentKeyTargetPolicy.assertStoredTargetsMatchCurrent(input);
}

export function assertSubmittedTargetsMatchCurrent(input: {
  readonly currentTargets: CurrentDocumentKekTargets;
  readonly targets: readonly DocumentContentKeyTargetEnvelope[];
}): void {
  contentKeyTargetPolicy.assertSubmittedTargetsMatchCurrent(input);
}
