import { base64ToBytes } from "@tearleads/encoding";
import { hkdfSha256Key } from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import { AES_256_KEY_BYTES, decryptWithDek } from "../../primitives/symmetric";
import { keyingDomainBytes } from "../core/canonical";
import { throwVerification } from "../core/shared";

const TEXT_ENCODER = new TextEncoder();
export const DOCUMENT_CONTENT_RECORD_HKDF_SALT: Uint8Array<ArrayBuffer> =
  TEXT_ENCODER.encode("tearleads.document.content-record-hkdf-salt");
const DOCUMENT_CONTENT_KEY_COMMITMENT_INFO_DOMAIN =
  "tearleads.document.content-key-commitment";

/**
 * Commits to a document's content key for one epoch without revealing it: a
 * 256-bit HKDF-SHA-256 output in its own domain so it derives no record or
 * plaintext-hash key. Shared across `@tearleads/crypto` (DEK bridges, sealed
 * DEK keyrings, signed bundles) and `@tearleads/client-sdk`.
 */
export async function deriveDocumentContentKeyCommitment(input: {
  readonly contentKey: Uint8Array;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
}): Promise<string> {
  if (input.documentId.length === 0) {
    throwVerification(
      "invalid_shape",
      "document content-key commitment requires a non-empty documentId",
    );
  }
  if (!Number.isInteger(input.contentKeyEpoch) || input.contentKeyEpoch < 1) {
    throwVerification(
      "invalid_shape",
      "document content-key commitment requires a positive integer epoch",
    );
  }
  if (input.contentKey.byteLength !== AES_256_KEY_BYTES) {
    throwVerification(
      "invalid_shape",
      "document content-key commitment requires a 32-byte key",
    );
  }
  const keyCopy = input.contentKey.slice();
  let material: CryptoKey;
  try {
    material = await crypto.subtle.importKey("raw", keyCopy, "HKDF", false, [
      "deriveBits",
    ]);
  } finally {
    keyCopy.fill(0);
  }
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: DOCUMENT_CONTENT_RECORD_HKDF_SALT,
      info: keyingDomainBytes(DOCUMENT_CONTENT_KEY_COMMITMENT_INFO_DOMAIN, {
        version: 1,
        objectKind: "document",
        objectId: input.documentId,
        contentKeyEpoch: input.contentKeyEpoch,
      }),
    },
    material,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

export async function assertDocumentContentKeyMatchesCommitment(input: {
  readonly contentKey: Uint8Array;
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
}): Promise<void> {
  const derived = await deriveDocumentContentKeyCommitment(input);
  if (derived !== input.contentKeyCommitment) {
    throwVerification(
      "hash_mismatch",
      `document content key for epoch ${input.contentKeyEpoch} does not match its epoch commitment`,
    );
  }
}

/**
 * Derives a domain-separated AES-256-GCM sealing key from a document DEK via
 * HKDF-SHA-256 so raw DEK bytes are never shared directly between HKDF record
 * derivations and AES-GCM bridge/keyring sealing. Callers must zero the
 * returned key buffer once sealing or opening finishes.
 */
export function deriveDocumentContentKeyArtifactSealKey(input: {
  readonly contentKey: Uint8Array;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly purpose: "keyring" | "predecessor-bridge";
}): Uint8Array {
  if (input.contentKey.byteLength !== AES_256_KEY_BYTES) {
    throwVerification(
      "invalid_shape",
      "document content-key artifact seal key requires a 32-byte key",
    );
  }
  const info = keyingDomainBytes(
    input.purpose === "keyring"
      ? "tearleads.document-content-key-keyring.seal-key"
      : "tearleads.document-content-key-predecessor-bridge.seal-key",
    {
      version: 1,
      objectKind: "document",
      objectId: input.documentId,
      contentKeyEpoch: input.contentKeyEpoch,
    },
  );
  return hkdfSha256Key(
    input.contentKey,
    DOCUMENT_CONTENT_RECORD_HKDF_SALT,
    info,
    AES_256_KEY_BYTES,
  );
}

/** Runs `use` with the key an artifact is sealed under, and zeroes it after. */
export async function withDocumentContentKeyArtifactSealKey<T>(
  input: Parameters<typeof deriveDocumentContentKeyArtifactSealKey>[0],
  use: (sealKey: Uint8Array) => Promise<T>,
): Promise<T> {
  const sealKey = deriveDocumentContentKeyArtifactSealKey(input);
  try {
    return await use(sealKey);
  } finally {
    sealKey.fill(0);
  }
}

/** Opens an artifact's base64 ciphertext, or refuses it as `label`. */
export function openDocumentContentKeyArtifact(
  label: string,
  key: Parameters<typeof deriveDocumentContentKeyArtifactSealKey>[0],
  sealed: { readonly iv: string; readonly ciphertext: string },
  additionalData: Uint8Array,
): Promise<Uint8Array> {
  return withDocumentContentKeyArtifactSealKey(key, (sealKey) =>
    decryptWithDek(
      {
        iv: base64ToBytes(sealed.iv),
        ciphertext: base64ToBytes(sealed.ciphertext),
      },
      sealKey,
      additionalData,
    ).catch(() =>
      throwVerification(
        "hash_mismatch",
        `${label} does not authenticate for its document and content-key epoch`,
      ),
    ),
  );
}
