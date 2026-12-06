import {
  computeDocumentContentKeyBundleHash,
  computeDocumentContentKeyKeyringHash,
  computeDocumentContentKeyPredecessorBridgeHash,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  KeyingVerificationError,
  normalizeDocumentContentKeyKeyring,
  normalizeDocumentContentKeyPredecessorBridge,
  type SignedDocumentContentKeyBundle,
  type VerifiedDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "@tearleads/crypto";
import { DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE } from "@tearleads/validators/response";
import { keyingVerificationHttpStatus } from "../../../keyingProjectionRecords";
import type { DocumentContentKeyEpochPlan } from "./documentContentKeyEpochPlan";
import {
  type CurrentDocumentKekTargets,
  DocumentContentKeyBundleError,
  type StoredDocumentContentKeyBundle,
} from "./documentContentKeyTargets";

export type DocumentContentKeySignerKeyResolver = (input: {
  readonly deviceName: string;
  readonly fingerprint: string;
  readonly userId: string;
}) => Promise<Uint8Array>;

export interface PreparedNewDocumentContentKeyEpoch {
  readonly kind: "first" | "rotate";
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
  readonly verifiedBundle: VerifiedDocumentContentKeyBundle;
}

export type PreparedDocumentContentKeyEpoch =
  | { readonly kind: "carry" }
  | PreparedNewDocumentContentKeyEpoch;

function verificationErrorToBundleError(
  error: KeyingVerificationError,
): DocumentContentKeyBundleError {
  const status = keyingVerificationHttpStatus(error);
  return new DocumentContentKeyBundleError(error.message, status);
}

/**
 * Cryptographically verifies a submitted signed content-key bundle (plus its
 * predecessor bridge and sealed DEK keyring on epoch >= 2) before opening a
 * new epoch row in `document_content_key_epochs`.
 */
export async function verifyNewDocumentContentKeyEpochBundle(input: {
  readonly actorUserId?: string | undefined;
  readonly expectedAuthorizingManifestHashes?: readonly string[] | undefined;
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly currentTargets: CurrentDocumentKekTargets;
  readonly documentId: string;
  readonly plan: Exclude<
    DocumentContentKeyEpochPlan,
    { readonly kind: "carry" }
  >;
  readonly predecessorBridge?:
    | DocumentContentKeyPredecessorBridge
    | null
    | undefined;
  readonly previousBundle: StoredDocumentContentKeyBundle | null;
  readonly resolveSignerPublicKey?:
    | DocumentContentKeySignerKeyResolver
    | undefined;
  readonly sealedKeyring?: DocumentContentKeyKeyring | null | undefined;
  readonly signedBundle?: SignedDocumentContentKeyBundle | undefined;
}): Promise<PreparedNewDocumentContentKeyEpoch> {
  if (!input.signedBundle) {
    // Only `rotate` can stem from a cached higher-epoch projection after a
    // database restore; a `first` (epoch 1) 400 cannot recover by refetching.
    throw new DocumentContentKeyBundleError(
      "Opening a document content-key epoch requires a signed content-key bundle",
      400,
      input.plan.kind === "rotate"
        ? DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE
        : undefined,
    );
  }
  if (!input.resolveSignerPublicKey) {
    throw new DocumentContentKeyBundleError(
      "Document content-key bundle signer verification is unavailable",
      400,
    );
  }
  const signerPublicKey = await input.resolveSignerPublicKey({
    deviceName: input.signedBundle.signerDeviceId,
    fingerprint: input.signedBundle.signerKeyFingerprint,
    userId: input.signedBundle.signerUserId,
  });
  const predecessorBridge = input.predecessorBridge ?? null;
  const sealedKeyring = input.sealedKeyring ?? null;
  const verified = await verifyDocumentContentKeyBundle({
    bundle: input.signedBundle,
    expectedContentKeyCommitment: input.contentKeyCommitment,
    expectedContentKeyEpoch: input.contentKeyEpoch,
    expectedDocumentId: input.documentId,
    expectedLinkSetManifestHash: input.currentTargets.linkSetManifestHash,
    expectedOpeningContainerManifestHashes:
      input.currentTargets.linkedContainerManifestHashes,
    ...(input.expectedAuthorizingManifestHashes !== undefined
      ? {
          expectedAuthorizingManifestHashes:
            input.expectedAuthorizingManifestHashes,
        }
      : {}),
    expectedOrganizationId: input.currentTargets.organizationId,
    expectedPredecessorCommitment:
      input.plan.kind === "rotate"
        ? (input.previousBundle?.contentKeyCommitment ?? null)
        : null,
    expectedSignerUserId: input.actorUserId,
    predecessorBridge,
    sealedKeyring,
    signerPublicKey,
  });
  if (!verified.ok) {
    throw verificationErrorToBundleError(verified.error);
  }
  return {
    kind: input.plan.kind,
    predecessorBridge:
      predecessorBridge === null
        ? null
        : normalizeDocumentContentKeyPredecessorBridge(predecessorBridge),
    sealedKeyring:
      sealedKeyring === null
        ? null
        : normalizeDocumentContentKeyKeyring(sealedKeyring),
    verifiedBundle: verified.value,
  };
}

async function assertCarriedArtifactHashMatches<T>(input: {
  readonly artifact: T | null | undefined;
  readonly expectedHash: string | null;
  readonly hashArtifact: (value: T) => Promise<string>;
  readonly onConflict: (message: string) => Error;
}): Promise<void> {
  if (input.artifact === undefined) return;
  if (input.artifact === null) {
    if (input.expectedHash !== null) {
      throw input.onConflict("Document content-key bundle conflict");
    }
    return;
  }
  const actualHash = await input.hashArtifact(input.artifact);
  if (actualHash !== input.expectedHash) {
    throw input.onConflict("Document content-key bundle conflict");
  }
}

async function computeCarriedSignedBundleHash(
  signedBundle: SignedDocumentContentKeyBundle,
): Promise<string> {
  try {
    return await computeDocumentContentKeyBundleHash(signedBundle);
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      throw new DocumentContentKeyBundleError(error.message, 400);
    }
    throw error;
  }
}

/**
 * When a carry/refresh submission optionally echoes write-once epoch artifacts
 * (such as an idempotent retry of a create or rotation), every supplied
 * artifact must hash identically to the committed epoch row.
 */
export async function assertCarriedEpochArtifactsMatchExisting(input: {
  readonly existingBundle: StoredDocumentContentKeyBundle;
  readonly predecessorBridge?:
    | DocumentContentKeyPredecessorBridge
    | null
    | undefined;
  readonly sealedKeyring?: DocumentContentKeyKeyring | null | undefined;
  readonly signedBundle?: SignedDocumentContentKeyBundle | undefined;
  readonly onConflict: (message: string) => Error;
}): Promise<void> {
  if (input.signedBundle !== undefined) {
    const submittedHash = await computeCarriedSignedBundleHash(
      input.signedBundle,
    );
    if (submittedHash !== input.existingBundle.bundleHash) {
      throw input.onConflict("Document content-key bundle conflict");
    }
  }
  await assertCarriedArtifactHashMatches({
    artifact: input.predecessorBridge,
    expectedHash: input.existingBundle.signedBundle.predecessorBridgeHash,
    hashArtifact: computeDocumentContentKeyPredecessorBridgeHash,
    onConflict: input.onConflict,
  });
  await assertCarriedArtifactHashMatches({
    artifact: input.sealedKeyring,
    expectedHash: input.existingBundle.signedBundle.sealedKeyringHash,
    hashArtifact: computeDocumentContentKeyKeyringHash,
    onConflict: input.onConflict,
  });
}
