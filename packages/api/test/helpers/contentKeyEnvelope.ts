import {
  BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
  type ContentKeyEnvelopeKind,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
  ML_KEM1024_CIPHERTEXT_BYTES,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";

/** Structurally valid opaque material for tests that do not decrypt it. */
export function contentKeyEnvelopeFixture(
  kind: ContentKeyEnvelopeKind,
  seed: string,
): {
  readonly wrappedKey: string;
  readonly wrappingMetadata: {
    readonly suite: string;
    readonly kemCipherText: string;
  };
} {
  // Derived from the seed, not shared: an equality check over envelopes must
  // be able to fail on the metadata alone, not only on the wrapped key.
  const kemCipherText = new Uint8Array(ML_KEM1024_CIPHERTEXT_BYTES);
  for (let offset = 0; offset < ML_KEM1024_CIPHERTEXT_BYTES; offset += 32) {
    const block = new Bun.CryptoHasher("sha256")
      .update(`kem:${seed}:${offset}`)
      .digest();
    kemCipherText.set(
      block.subarray(0, Math.min(32, ML_KEM1024_CIPHERTEXT_BYTES - offset)),
      offset,
    );
  }
  return {
    wrappedKey: new Bun.CryptoHasher("sha384").update(seed).digest("base64"),
    wrappingMetadata: {
      suite:
        kind === "Blob"
          ? BLOB_CONTENT_KEY_KEM_WRAP_SUITE
          : DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
      kemCipherText: bytesToBase64(kemCipherText),
    },
  };
}
