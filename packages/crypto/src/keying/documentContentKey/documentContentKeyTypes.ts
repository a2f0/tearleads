import type { DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE } from "../containerKek/contentKeyTargetTypes";
import { verifiedBrandValue } from "../core/keyingVerifiedBrand";

export const DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE =
  "tearleads.document.content-key-wrap.aes-256-gcm-predecessor-dek" as const;

export const DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE =
  "tearleads.document.content-key-keyring.aes-256-gcm-current-dek" as const;

export interface DocumentContentKeyPredecessorBridge {
  readonly version: 1;
  readonly wrappingSuite: typeof DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE;
  readonly documentId: string;
  readonly predecessorEpoch: number;
  readonly predecessorCommitment: string;
  readonly successorEpoch: number;
  readonly successorCommitment: string;
  readonly iv: string;
  readonly wrappedKey: string;
}

export interface DocumentContentKeyKeyring {
  readonly version: 1;
  readonly sealingSuite: typeof DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE;
  readonly documentId: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
  readonly iv: string;
  readonly sealed: string;
}

export interface DocumentContentKeyKeyringEntry {
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
  readonly keyMaterial: Uint8Array;
}

const verifiedDocumentContentKeyKeyringEntryDocumentId: unique symbol = Symbol(
  "verifiedDocumentContentKeyKeyringEntryDocumentId",
);

export interface VerifiedDocumentContentKeyKeyringEntry
  extends DocumentContentKeyKeyringEntry {
  readonly [verifiedDocumentContentKeyKeyringEntryDocumentId]: string;
}

export function makeVerifiedDocumentContentKeyKeyringEntry(
  entry: DocumentContentKeyKeyringEntry,
  documentId: string,
): VerifiedDocumentContentKeyKeyringEntry {
  return {
    contentKeyEpoch: entry.contentKeyEpoch,
    contentKeyCommitment: entry.contentKeyCommitment,
    keyMaterial: entry.keyMaterial,
    [verifiedDocumentContentKeyKeyringEntryDocumentId]: documentId,
  };
}

export function isVerifiedDocumentContentKeyKeyringEntryForDocument(
  entry: DocumentContentKeyKeyringEntry,
  documentId: string,
): entry is VerifiedDocumentContentKeyKeyringEntry {
  return (
    Reflect.get(entry, verifiedDocumentContentKeyKeyringEntryDocumentId) ===
    documentId
  );
}

export interface DocumentContentKeyBundleTarget {
  readonly containerId: string;
  readonly containerManifestHash: string;
  readonly containerKeyEpochId: string;
  readonly containerKeyEpoch: number;
  readonly wrappedKey: string;
  readonly wrappingMetadata: {
    readonly suite: typeof DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE;
    readonly kemCipherText: string;
  };
}

export interface UnsignedDocumentContentKeyBundle {
  readonly version: 1;
  readonly documentId: string;
  readonly organizationId: string;
  readonly linkSetManifestHash: string;
  readonly targetHash: string;
  readonly contentKeyEpoch: number;
  readonly contentKeyCommitment: string;
  readonly predecessorBridgeHash: string | null;
  readonly sealedKeyringHash: string | null;
  readonly targetEnvelopesHash: string;
  readonly signerUserId: string;
  readonly signerDeviceId: string;
  readonly signerKeyFingerprint: string;
  readonly signedAt: string;
}

export interface SignedDocumentContentKeyBundle
  extends UnsignedDocumentContentKeyBundle {
  readonly signature: string;
}

const verifiedDocumentContentKeyBundleBrand: unique symbol = Symbol(
  "verifiedDocumentContentKeyBundle",
);

export interface VerifiedDocumentContentKeyBundle {
  readonly bundle: SignedDocumentContentKeyBundle;
  readonly bundleHash: string;
  readonly [verifiedDocumentContentKeyBundleBrand]: true;
}

export function makeVerifiedDocumentContentKeyBundle(
  value: Omit<
    VerifiedDocumentContentKeyBundle,
    typeof verifiedDocumentContentKeyBundleBrand
  >,
): VerifiedDocumentContentKeyBundle {
  return {
    ...value,
    [verifiedDocumentContentKeyBundleBrand]: verifiedBrandValue,
  };
}
