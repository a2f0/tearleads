export function contentKeyEnvelopeFixture<Kind extends "document" | "blob">(
  kind: Kind,
) {
  return {
    wrappedKey: "A".repeat(64),
    wrappingMetadata: {
      suite:
        `tearleads.${kind}.content-key-wrap.ml-kem-1024-aes-256-gcm-container-kek` as const,
      kemCipherText: `${"A".repeat(2091)}=`,
    },
  };
}
