import { throwVerification } from "../core/shared";
import {
  assertSealedDocumentContentKeyKeyringLength,
  computeDocumentContentKeyKeyringHash,
  normalizeDocumentContentKeyKeyring,
} from "./documentContentKeyKeyring";
import {
  computeDocumentContentKeyPredecessorBridgeHash,
  normalizeDocumentContentKeyPredecessorBridge,
} from "./documentContentKeyPredecessor";
import type {
  DocumentContentKeyKeyring,
  DocumentContentKeyPredecessorBridge,
  SignedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";

const LABEL = "document content-key bundle";

async function assertBundlePredecessorBridge(
  bundle: SignedDocumentContentKeyBundle,
  predecessorBridge: DocumentContentKeyPredecessorBridge | null,
  expectedPredecessorCommitment?: string | null,
): Promise<void> {
  if (bundle.predecessorBridgeHash === null) {
    if (predecessorBridge !== null) {
      throwVerification(
        "invalid_shape",
        `${LABEL} at epoch 1 must not accompany a predecessor bridge`,
      );
    }
    return;
  }
  if (predecessorBridge === null) {
    throwVerification(
      "missing_dependency",
      `${LABEL} requires its committed predecessor bridge`,
    );
  }
  const normalizedBridge =
    normalizeDocumentContentKeyPredecessorBridge(predecessorBridge);
  if (
    normalizedBridge.documentId !== bundle.documentId ||
    normalizedBridge.successorEpoch !== bundle.contentKeyEpoch ||
    normalizedBridge.successorCommitment !== bundle.contentKeyCommitment
  ) {
    throwVerification(
      "object_mismatch",
      `${LABEL} predecessor bridge does not match bundle epoch or commitment`,
    );
  }
  if (
    expectedPredecessorCommitment !== undefined &&
    expectedPredecessorCommitment !== null &&
    normalizedBridge.predecessorCommitment !== expectedPredecessorCommitment
  ) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} predecessor bridge does not match expected predecessor commitment`,
    );
  }
  if (
    (await computeDocumentContentKeyPredecessorBridgeHash(normalizedBridge)) !==
    bundle.predecessorBridgeHash
  ) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} predecessorBridgeHash does not match predecessor bridge`,
    );
  }
}

async function assertBundleSealedKeyring(
  bundle: SignedDocumentContentKeyBundle,
  sealedKeyring: DocumentContentKeyKeyring | null,
  requireSealedKeyring: boolean,
): Promise<void> {
  if (bundle.sealedKeyringHash === null) {
    if (sealedKeyring !== null) {
      throwVerification(
        "invalid_shape",
        `${LABEL} at epoch 1 must not accompany a sealed keyring`,
      );
    }
    return;
  }
  if (sealedKeyring === null) {
    if (!requireSealedKeyring) return;
    throwVerification(
      "missing_dependency",
      `${LABEL} requires its committed sealed keyring`,
    );
  }
  const normalizedKeyring = normalizeDocumentContentKeyKeyring(sealedKeyring);
  if (
    normalizedKeyring.documentId !== bundle.documentId ||
    normalizedKeyring.contentKeyEpoch !== bundle.contentKeyEpoch ||
    normalizedKeyring.contentKeyCommitment !== bundle.contentKeyCommitment
  ) {
    throwVerification(
      "object_mismatch",
      `${LABEL} sealed keyring does not match bundle epoch or commitment`,
    );
  }
  assertSealedDocumentContentKeyKeyringLength(
    normalizedKeyring,
    bundle.contentKeyEpoch,
  );
  if (
    (await computeDocumentContentKeyKeyringHash(normalizedKeyring)) !==
    bundle.sealedKeyringHash
  ) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} sealedKeyringHash does not match sealed keyring`,
    );
  }
}

export async function assertDocumentContentKeyBundleArtifacts(
  bundle: SignedDocumentContentKeyBundle,
  input: {
    readonly expectedPredecessorCommitment?: string | null | undefined;
    readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
    readonly requireSealedKeyring?: boolean | undefined;
    readonly sealedKeyring: DocumentContentKeyKeyring | null;
  },
): Promise<void> {
  await assertBundlePredecessorBridge(
    bundle,
    input.predecessorBridge,
    input.expectedPredecessorCommitment,
  );
  await assertBundleSealedKeyring(
    bundle,
    input.sealedKeyring,
    input.requireSealedKeyring ?? true,
  );
}
