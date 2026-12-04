import { describe, expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import {
  deriveDocumentContentKeyArtifactSealKey,
  deriveDocumentContentKeyCommitment,
} from "./documentContentKeyCommitment";
import {
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  normalizeDocumentContentKeyPredecessorBridge,
  unwrapDocumentContentKeyPredecessorBridge,
} from "./documentContentKeyPredecessor";
import { DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE } from "./documentContentKeyTypes";

function makeKey(seed: number): Uint8Array {
  return Uint8Array.from(
    { length: 32 },
    (_unused, index) => (seed + index * 11) % 256,
  );
}

describe("documentContentKeyPredecessor", () => {
  test("creates, hashes, and unwraps a predecessor bridge across consecutive epochs", async () => {
    const documentId = "doc-bridge-1";
    const key1 = makeKey(1);
    const key2 = makeKey(2);
    const commitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });
    const commitment2 = await deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    });

    const bridge = await createDocumentContentKeyPredecessorBridge({
      documentId,
      predecessorContentKey: key1,
      predecessorEpoch: 1,
      predecessorCommitment: commitment1,
      successorContentKey: key2,
      successorEpoch: 2,
      successorCommitment: commitment2,
    });

    const hash = await computeDocumentContentKeyPredecessorBridgeHash(bridge);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const unwrapped = await unwrapDocumentContentKeyPredecessorBridge({
      bridge,
      successorContentKey: key2,
      expectedPredecessorCommitment: commitment1,
    });
    expect(unwrapped).toEqual(key1);
  });

  test("rejects key reuse, non-consecutive epochs, and tampered metadata", async () => {
    const documentId = "doc-bridge-2";
    const key1 = makeKey(5);
    const key2 = makeKey(6);
    const commitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });
    const commitment2 = await deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    });

    await expect(
      createDocumentContentKeyPredecessorBridge({
        documentId,
        predecessorContentKey: key1,
        predecessorEpoch: 1,
        predecessorCommitment: commitment1,
        successorContentKey: key1,
        successorEpoch: 2,
        successorCommitment: await deriveDocumentContentKeyCommitment({
          contentKey: key1,
          contentKeyEpoch: 2,
          documentId,
        }),
      }),
    ).rejects.toThrow(KeyingVerificationError);

    const bridge = await createDocumentContentKeyPredecessorBridge({
      documentId,
      predecessorContentKey: key1,
      predecessorEpoch: 1,
      predecessorCommitment: commitment1,
      successorContentKey: key2,
      successorEpoch: 2,
      successorCommitment: commitment2,
    });

    expect(() =>
      normalizeDocumentContentKeyPredecessorBridge({
        ...bridge,
        successorEpoch: 3,
      }),
    ).toThrow(KeyingVerificationError);

    expect(() =>
      normalizeDocumentContentKeyPredecessorBridge({
        ...bridge,
        iv: bytesToBase64(new Uint8Array(8)),
      }),
    ).toThrow(KeyingVerificationError);

    const flippedWrapped = base64ToBytes(bridge.wrappedKey);
    flippedWrapped[0] = (flippedWrapped[0] ?? 0) ^ 0xff;
    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge: { ...bridge, wrappedKey: bytesToBase64(flippedWrapped) },
        successorContentKey: key2,
        expectedPredecessorCommitment: commitment1,
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch" });

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge: { ...bridge, documentId: "doc-other" },
        successorContentKey: key2,
        expectedPredecessorCommitment: commitment1,
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge,
        successorContentKey: key2,
        expectedPredecessorCommitment: commitment2,
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });

  test("rejects a self-consistent-but-wrong bridge solely via expectedPredecessorCommitment", async () => {
    const documentId = "doc-self-consistent-bridge";
    const honestKey1 = makeKey(11);
    const garbageKey1 = makeKey(88);
    const key2 = makeKey(22);
    const honestCommitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: honestKey1,
      contentKeyEpoch: 1,
      documentId,
    });
    const garbageCommitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: garbageKey1,
      contentKeyEpoch: 1,
      documentId,
    });
    const commitment2 = await deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    });

    // Dishonest rotator seals a self-consistent garbage predecessor key paired
    // with garbageKey1's own commitment. Only comparing against the stored
    // authoritative epoch-1 commitment catches this.
    const selfConsistentWrongBridge =
      await createDocumentContentKeyPredecessorBridge({
        documentId,
        predecessorContentKey: garbageKey1,
        predecessorEpoch: 1,
        predecessorCommitment: garbageCommitment1,
        successorContentKey: key2,
        successorEpoch: 2,
        successorCommitment: commitment2,
      });

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge: selfConsistentWrongBridge,
        successorContentKey: key2,
        expectedPredecessorCommitment: honestCommitment1,
      }),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
    });
  });

  test("detects a malicious rotator sealing wrong predecessor key material via commitment check", async () => {
    const documentId = "doc-poisoned-bridge";
    const honestKey1 = makeKey(10);
    const garbageKey1 = makeKey(99);
    const key2 = makeKey(20);
    const honestCommitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: honestKey1,
      contentKeyEpoch: 1,
      documentId,
    });
    const commitment2 = await deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    });

    // A dishonest rotator bypasses createDocumentContentKeyPredecessorBridge
    // and seals garbageKey1 under key2 while claiming honestCommitment1.
    const aad = new TextEncoder().encode(
      serializeKeyingCanonicalJson({
        domain: "tearleads.document-content-key-predecessor-bridge.aad",
        payload: {
          version: 1,
          wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
          documentId,
          predecessorEpoch: 1,
          predecessorCommitment: honestCommitment1,
          successorEpoch: 2,
          successorCommitment: commitment2,
        },
      }),
    );
    const bridgeSealKey = deriveDocumentContentKeyArtifactSealKey({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
      purpose: "predecessor-bridge",
    });
    const poisoned = await encryptWithDek(garbageKey1, bridgeSealKey, aad);

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge: {
          version: 1,
          wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
          documentId,
          predecessorEpoch: 1,
          predecessorCommitment: honestCommitment1,
          successorEpoch: 2,
          successorCommitment: commitment2,
          iv: bytesToBase64(poisoned.iv),
          wrappedKey: bytesToBase64(poisoned.ciphertext),
        },
        successorContentKey: key2,
        expectedPredecessorCommitment: honestCommitment1,
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });
});
