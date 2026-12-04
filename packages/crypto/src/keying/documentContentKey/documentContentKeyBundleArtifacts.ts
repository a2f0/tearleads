import { bytesToBase64 } from "@tearleads/encoding";
import { ContentKeyEnvelopeError } from "../../envelopes/contentKeyEnvelope";
import { decodeMlKemContentKeyEnvelope } from "../../envelopes/mlKemContentKeyEnvelope";
import { DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE } from "../containerKek/contentKeyTargetTypes";
import { computeKeyingDomainHash } from "../core/canonical";
import type { KeyingCanonicalPayload } from "../core/canonicalJsonTypes";
import {
  assertExactKeys,
  normalizeSortedUniqueArray,
  readHashString,
  readPositiveInteger,
  readString,
  throwVerification,
} from "../core/shared";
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
  DocumentContentKeyBundleTarget,
  DocumentContentKeyKeyring,
  DocumentContentKeyPredecessorBridge,
  SignedDocumentContentKeyBundle,
} from "./documentContentKeyTypes";

const LABEL = "document content-key bundle";

function normalizeBundleTarget(value: unknown): DocumentContentKeyBundleTarget {
  const record = assertExactKeys(
    value,
    [
      "containerId",
      "containerKeyEpoch",
      "containerKeyEpochId",
      "containerManifestHash",
      "wrappedKey",
      "wrappingMetadata",
    ],
    `${LABEL} target`,
  );
  const containerId = readString(record, "containerId", `${LABEL} target`);
  const containerManifestHash = readHashString(
    record,
    "containerManifestHash",
    `${LABEL} target`,
  );
  const containerKeyEpochId = readString(
    record,
    "containerKeyEpochId",
    `${LABEL} target`,
  );
  const containerKeyEpoch = readPositiveInteger(
    record,
    "containerKeyEpoch",
    `${LABEL} target`,
  );
  const wrappedKey = readString(record, "wrappedKey", `${LABEL} target`);
  let kemCipherText: string;
  try {
    const decoded = decodeMlKemContentKeyEnvelope({
      envelope: { wrappedKey, wrappingMetadata: record.wrappingMetadata },
      kind: "Document",
      origin: "submission",
    });
    kemCipherText = bytesToBase64(decoded.kemCipherText);
  } catch (error) {
    throwVerification(
      "invalid_shape",
      error instanceof ContentKeyEnvelopeError
        ? error.message
        : `${LABEL} target envelope is invalid`,
    );
  }
  return {
    containerId,
    containerManifestHash,
    containerKeyEpochId,
    containerKeyEpoch,
    wrappedKey,
    wrappingMetadata: {
      suite: DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
      kemCipherText,
    },
  };
}

/**
 * Canonical commitment to every target envelope in a signed document
 * content-key bundle. Sorting by `containerId` ensures one deterministic hash
 * independent of wire ordering and binds every container wrap to the signer's
 * ML-DSA-87 signature.
 */
export async function computeDocumentContentKeyBundleTargetsHash(
  targets: readonly DocumentContentKeyBundleTarget[],
): Promise<string> {
  if (!Array.isArray(targets) || targets.length === 0) {
    throwVerification(
      "missing_dependency",
      `${LABEL} must include at least one target`,
    );
  }
  const normalized = normalizeSortedUniqueArray(
    targets,
    normalizeBundleTarget,
    (target) => target.containerId,
    `${LABEL} targets`,
  );
  const payload: KeyingCanonicalPayload<{
    targets: DocumentContentKeyBundleTarget[];
  }> = { targets: normalized };
  return computeKeyingDomainHash(
    "tearleads.keying.document-content-key-bundle-targets",
    payload,
  );
}

async function assertBundleTargets(
  bundle: SignedDocumentContentKeyBundle,
  targets: readonly DocumentContentKeyBundleTarget[] | undefined,
): Promise<void> {
  if (targets === undefined) return;
  const computedTargetsHash =
    await computeDocumentContentKeyBundleTargetsHash(targets);
  if (computedTargetsHash !== bundle.targetsHash) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} targetsHash does not match served target envelopes`,
    );
  }
}

async function assertBundlePredecessorBridge(
  bundle: SignedDocumentContentKeyBundle,
  predecessorBridge: DocumentContentKeyPredecessorBridge | null | undefined,
): Promise<void> {
  if (predecessorBridge === undefined) return;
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
  sealedKeyring: DocumentContentKeyKeyring | null | undefined,
): Promise<void> {
  if (sealedKeyring === undefined) return;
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
    throwVerification(
      "missing_dependency",
      `${LABEL} requires its committed sealed keyring`,
    );
  }
  const normalizedKeyring = normalizeDocumentContentKeyKeyring(sealedKeyring);
  assertSealedDocumentContentKeyKeyringLength(
    normalizedKeyring,
    bundle.contentKeyEpoch,
  );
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
    readonly targets?: readonly DocumentContentKeyBundleTarget[] | undefined;
    readonly predecessorBridge?:
      | DocumentContentKeyPredecessorBridge
      | null
      | undefined;
    readonly sealedKeyring?: DocumentContentKeyKeyring | null | undefined;
  },
): Promise<void> {
  await assertBundleTargets(bundle, input.targets);
  await assertBundlePredecessorBridge(bundle, input.predecessorBridge);
  await assertBundleSealedKeyring(bundle, input.sealedKeyring);
}
