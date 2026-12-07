import { bytesToBase64 } from "@tearleads/encoding";
import { sealedDocumentContentKeyKeyringBytes } from "@tearleads/validators/util";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
} from "./documentContentKeyTypes";

/*
 * The artifacts the document content-key vectors are written from. Nothing
 * here is random or sealed under a key: a verifier reads a bridge's and a
 * keyring's ciphertext as bytes of a length and never opens it, so the
 * ciphertexts are patterns, and every vector is the same on every run.
 */

export const VECTOR_DOCUMENT_ID = "document-1";
export const VECTOR_ORGANIZATION_ID = "organization-1";

/** A hash that is `character` 64 times. */
export function vectorHash(character: string): string {
  return character.repeat(64);
}

export const COMMITMENT_1 = vectorHash("1");
export const COMMITMENT_2 = vectorHash("2");
export const COMMITMENT_3 = vectorHash("3");

/** `length` bytes that differ from byte to byte and from seed to seed. */
export function vectorBytes(length: number, seed: number): Uint8Array {
  return Uint8Array.from(
    { length },
    (_unused, index) => (seed + index * 17) % 256,
  );
}

/** `length` bytes of a pattern, in base64. */
export function vectorBase64(length: number, seed: number): string {
  return bytesToBase64(vectorBytes(length, seed));
}

/** A bridge from epoch `successorEpoch - 1` to `successorEpoch`. */
export function vectorBridge(successorEpoch = 2) {
  return {
    version: 1 as const,
    wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
    documentId: VECTOR_DOCUMENT_ID,
    predecessorEpoch: successorEpoch - 1,
    predecessorCommitment: COMMITMENT_1,
    successorEpoch,
    successorCommitment: COMMITMENT_2,
    iv: vectorBase64(12, 5),
    wrappedKey: vectorBase64(48, 7),
  };
}

/** A keyring sealed at `contentKeyEpoch`. */
export function vectorKeyring(contentKeyEpoch = 2) {
  return {
    version: 1 as const,
    sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
    documentId: VECTOR_DOCUMENT_ID,
    contentKeyEpoch,
    contentKeyCommitment: COMMITMENT_2,
    iv: vectorBase64(12, 9),
    sealed: vectorBase64(
      sealedDocumentContentKeyKeyringBytes(contentKeyEpoch),
      11,
    ),
  };
}

/** An unsigned bundle at epoch 2, which commits to a bridge and a keyring. */
export function vectorUnsignedBundle() {
  return {
    version: 1 as const,
    documentId: VECTOR_DOCUMENT_ID,
    organizationId: VECTOR_ORGANIZATION_ID,
    linkSetManifestHash: vectorHash("a"),
    openingContainerManifestHashes: [vectorHash("b"), vectorHash("c")],
    authorizingManifestHashes: [
      vectorHash("b"),
      vectorHash("c"),
      vectorHash("d"),
    ],
    contentKeyEpoch: 2,
    contentKeyCommitment: COMMITMENT_2,
    predecessorBridgeHash: vectorHash("e"),
    sealedKeyringHash: vectorHash("f"),
    signerUserId: "user-1",
    signerDeviceId: "device-1",
    signerKeyFingerprint: vectorHash("9"),
    signedAt: "2026-12-04T12:05:00.000Z",
  };
}

/** An unsigned bundle at epoch 1, which commits to neither. */
export function vectorFirstEpochBundle() {
  return {
    ...vectorUnsignedBundle(),
    contentKeyEpoch: 1,
    contentKeyCommitment: COMMITMENT_1,
    predecessorBridgeHash: null,
    sealedKeyringHash: null,
  };
}

/** `count` distinct hashes in canonical order. */
export function vectorHashes(count: number): string[] {
  return Array.from({ length: count }, (_unused, index) =>
    index.toString(16).padStart(64, "0"),
  );
}

/** What stands in for a value that is not an artifact at all. */
export const NOT_ARTIFACTS: readonly (readonly [string, unknown])[] = [
  ["nothing", undefined],
  ["null", null],
  ["a string", "artifact"],
  ["a number", 1],
];
