import { describe, expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { deriveContainerKekWrappingPublicKey } from "../keying/containerKek/containerKekWrapping";
import {
  BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
  DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
} from "../keying/containerKek/contentKeyTargetTypes";
import {
  ContentKeyEnvelopeError,
  type ContentKeyWrapBinding,
} from "./contentKeyEnvelope";
import {
  decodeMlKemContentKeyEnvelope,
  unwrapContentKeyFromContainerKek,
  wrapContentKeyToContainerPublicKey,
} from "./mlKemContentKeyEnvelope";

function makeKey(seed: number): Uint8Array {
  return Uint8Array.from(
    { length: 32 },
    (_unused, index) => (seed + index) % 256,
  );
}

function binding(
  overrides: Partial<ContentKeyWrapBinding> = {},
): ContentKeyWrapBinding {
  return {
    kind: "Document",
    objectId: "doc-1",
    contentKeyEpoch: 2,
    containerId: "container-b",
    containerKeyEpochId: "tearleads.container-kek.v1.sha256:epoch-b",
    ...overrides,
  };
}

describe("ML-KEM-1024 content-key envelopes", () => {
  test("round-trips both document and blob content keys using only the container public key to wrap", async () => {
    const containerKek = makeKey(11);
    const containerPublicKey = await deriveContainerKekWrappingPublicKey({
      containerId: "container-b",
      keyMaterial: containerKek,
    });
    const dek = makeKey(42);

    for (const kind of ["Document", "Blob"] as const) {
      const bound = binding({ kind, objectId: `${kind.toLowerCase()}-1` });
      const wrapped = await wrapContentKeyToContainerPublicKey({
        binding: bound,
        containerKeyPublicKey: containerPublicKey,
        contentKey: dek,
      });

      expect(wrapped.wrappingMetadata.suite).toBe(
        kind === "Document"
          ? DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE
          : BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
      );
      expect(
        decodeMlKemContentKeyEnvelope({
          envelope: wrapped,
          kind,
          origin: "submission",
        }).suite,
      ).toBe(wrapped.wrappingMetadata.suite);

      const unwrapped = await unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek,
        envelope: wrapped,
        expectedContainerKeyPublicKey: containerPublicKey,
        origin: "submission",
      });
      expect(unwrapped).toEqual(dek);
    }
  });

  test("rejects cross-kind, cross-object, cross-epoch, cross-container, and wrong-KEK replay", async () => {
    const containerKek = makeKey(11);
    const otherContainerKek = makeKey(99);
    const containerPublicKey = await deriveContainerKekWrappingPublicKey({
      containerId: "container-b",
      keyMaterial: containerKek,
    });
    const dek = makeKey(77);
    const bound = binding();
    const wrapped = await wrapContentKeyToContainerPublicKey({
      binding: bound,
      containerKeyPublicKey: containerPublicKey,
      contentKey: dek,
    });

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: { ...bound, kind: "Blob" },
        containerKek,
        envelope: {
          ...wrapped,
          wrappingMetadata: {
            ...wrapped.wrappingMetadata,
            suite: BLOB_CONTENT_KEY_KEM_WRAP_SUITE,
          },
        },
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: { ...bound, objectId: "doc-2" },
        containerKek,
        envelope: wrapped,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: { ...bound, contentKeyEpoch: 3 },
        containerKek,
        envelope: wrapped,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: { ...bound, containerId: "container-c" },
        containerKek,
        envelope: wrapped,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: { ...bound, containerKeyEpochId: "other-epoch-id" },
        containerKek,
        envelope: wrapped,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek: otherContainerKek,
        envelope: wrapped,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek: otherContainerKek,
        envelope: wrapped,
        expectedContainerKeyPublicKey: containerPublicKey,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);
  });

  test("rejects tampered ciphertext, bad lengths, non-canonical base64, and extra submission fields", async () => {
    const containerKek = makeKey(19);
    const containerPublicKey = await deriveContainerKekWrappingPublicKey({
      containerId: "container-b",
      keyMaterial: containerKek,
    });
    const bound = binding();
    const wrapped = await wrapContentKeyToContainerPublicKey({
      binding: bound,
      containerKeyPublicKey: containerPublicKey,
      contentKey: makeKey(5),
    });

    const flippedWrapped = base64ToBytes(wrapped.wrappedKey);
    flippedWrapped[0] = (flippedWrapped[0] ?? 0) ^ 0xff;
    await expect(
      unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek,
        envelope: {
          ...wrapped,
          wrappedKey: bytesToBase64(flippedWrapped),
        },
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    const flippedKem = base64ToBytes(wrapped.wrappingMetadata.kemCipherText);
    flippedKem[20] = (flippedKem[20] ?? 0) ^ 0xff;
    await expect(
      unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek,
        envelope: {
          ...wrapped,
          wrappingMetadata: {
            ...wrapped.wrappingMetadata,
            kemCipherText: bytesToBase64(flippedKem),
          },
        },
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    // Wrong-length kemCipherText and wrappedKey.
    expect(() =>
      decodeMlKemContentKeyEnvelope({
        envelope: {
          ...wrapped,
          wrappingMetadata: {
            ...wrapped.wrappingMetadata,
            kemCipherText: bytesToBase64(new Uint8Array(32)),
          },
        },
        kind: "Document",
        origin: "submission",
      }),
    ).toThrow(ContentKeyEnvelopeError);
    expect(() =>
      decodeMlKemContentKeyEnvelope({
        envelope: {
          ...wrapped,
          wrappedKey: bytesToBase64(new Uint8Array(32)),
        },
        kind: "Document",
        origin: "submission",
      }),
    ).toThrow(ContentKeyEnvelopeError);

    // Non-canonical base64 kemCipherText (non-zero unused pad bits before '=').
    const base64Alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const canonicalKem = wrapped.wrappingMetadata.kemCipherText;
    const padCharIndex = canonicalKem.length - 2;
    const currentIndex = base64Alphabet.indexOf(
      canonicalKem[padCharIndex] ?? "A",
    );
    const nonCanonicalChar = base64Alphabet[currentIndex ^ 1] ?? "B";
    const nonCanonicalKem = `${canonicalKem.slice(0, padCharIndex)}${nonCanonicalChar}=`;
    expect(nonCanonicalKem).not.toBe(canonicalKem);
    expect(() =>
      decodeMlKemContentKeyEnvelope({
        envelope: {
          ...wrapped,
          wrappingMetadata: {
            ...wrapped.wrappingMetadata,
            kemCipherText: nonCanonicalKem,
          },
        },
        kind: "Document",
        origin: "submission",
      }),
    ).toThrow(ContentKeyEnvelopeError);

    // Non-canonical base64 wrappedKey (whitespace / invalid padding).
    expect(() =>
      decodeMlKemContentKeyEnvelope({
        envelope: {
          ...wrapped,
          wrappedKey: `${wrapped.wrappedKey.slice(0, -1)} `,
        },
        kind: "Document",
        origin: "submission",
      }),
    ).toThrow(ContentKeyEnvelopeError);

    const withExtra = {
      ...wrapped,
      wrappingMetadata: { ...wrapped.wrappingMetadata, futureField: "v2" },
    };
    expect(() =>
      decodeMlKemContentKeyEnvelope({
        envelope: withExtra,
        kind: "Document",
        origin: "submission",
      }),
    ).toThrow(ContentKeyEnvelopeError);
    expect(
      decodeMlKemContentKeyEnvelope({
        envelope: withExtra,
        kind: "Document",
        origin: "stored",
      }).suite,
    ).toBe(DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE);

    await expect(
      wrapContentKeyToContainerPublicKey({
        binding: bound,
        containerKeyPublicKey: containerPublicKey,
        contentKey: new Uint8Array(16),
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    // Malformed container public key and wrong-length KEK normalize to ContentKeyEnvelopeError.
    await expect(
      wrapContentKeyToContainerPublicKey({
        binding: bound,
        containerKeyPublicKey: "not-a-valid-ml-kem-public-key",
        contentKey: makeKey(5),
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek: new Uint8Array(16),
        envelope: wrapped,
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);

    await expect(
      unwrapContentKeyFromContainerKek({
        binding: bound,
        containerKek,
        envelope: wrapped,
        expectedContainerKeyPublicKey: "not-a-valid-ml-kem-public-key",
      }),
    ).rejects.toThrow(ContentKeyEnvelopeError);
  });
});
