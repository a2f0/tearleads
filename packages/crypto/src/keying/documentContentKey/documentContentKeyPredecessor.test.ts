import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import { deriveDocumentContentKeyArtifactSealKey } from "./documentContentKeyCommitment";
import {
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  normalizeDocumentContentKeyPredecessorBridge,
  unwrapDocumentContentKeyPredecessorBridge,
} from "./documentContentKeyPredecessor";
import {
  flipFirstBase64Byte,
  makeDocumentKeyCommitment,
  makePredecessorBridgeFixture,
} from "./documentContentKeyScenario.testFixtures";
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
    const { bridge, predecessorCommitment } =
      await makePredecessorBridgeFixture({
        documentId,
        predecessorContentKey: key1,
        successorContentKey: key2,
      });

    const hash = await computeDocumentContentKeyPredecessorBridgeHash(bridge);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    const unwrapped = await unwrapDocumentContentKeyPredecessorBridge({
      bridge,
      successorContentKey: key2,
      expectedPredecessorCommitment: predecessorCommitment,
    });
    expect(unwrapped).toEqual(key1);
  });

  test("rejects key reuse, non-consecutive epochs, and tampered metadata", async () => {
    const documentId = "doc-bridge-2";
    const key1 = makeKey(5);
    const key2 = makeKey(6);
    const { bridge, predecessorCommitment, successorCommitment } =
      await makePredecessorBridgeFixture({
        documentId,
        predecessorContentKey: key1,
        successorContentKey: key2,
      });

    await expect(
      createDocumentContentKeyPredecessorBridge({
        documentId,
        predecessorContentKey: key1,
        predecessorEpoch: 1,
        predecessorCommitment,
        successorContentKey: key1,
        successorEpoch: 2,
        successorCommitment: await makeDocumentKeyCommitment(
          documentId,
          2,
          key1,
        ),
      }),
    ).rejects.toThrow(KeyingVerificationError);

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

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge: {
          ...bridge,
          wrappedKey: flipFirstBase64Byte(bridge.wrappedKey),
        },
        successorContentKey: key2,
        expectedPredecessorCommitment: predecessorCommitment,
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch" });

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge: { ...bridge, documentId: "doc-other" },
        successorContentKey: key2,
        expectedPredecessorCommitment: predecessorCommitment,
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      unwrapDocumentContentKeyPredecessorBridge({
        bridge,
        successorContentKey: key2,
        expectedPredecessorCommitment: successorCommitment,
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });

  async function makeDishonestRotatorInputs(
    documentId: string,
    honestSeed: number,
    garbageSeed: number,
    successorSeed: number,
  ) {
    const honestKey1 = makeKey(honestSeed);
    const garbageKey1 = makeKey(garbageSeed);
    const key2 = makeKey(successorSeed);
    const [honestCommitment1, commitment2] = await Promise.all([
      makeDocumentKeyCommitment(documentId, 1, honestKey1),
      makeDocumentKeyCommitment(documentId, 2, key2),
    ]);
    return { honestKey1, garbageKey1, key2, honestCommitment1, commitment2 };
  }

  test("rejects a self-consistent-but-wrong bridge solely via expectedPredecessorCommitment", async () => {
    const documentId = "doc-self-consistent-bridge";
    const { garbageKey1, key2, honestCommitment1 } =
      await makeDishonestRotatorInputs(documentId, 11, 88, 22);

    // Dishonest rotator seals a self-consistent garbage predecessor key paired
    // with garbageKey1's own commitment. Only comparing against the stored
    // authoritative epoch-1 commitment catches this.
    const { bridge: selfConsistentWrongBridge } =
      await makePredecessorBridgeFixture({
        documentId,
        predecessorContentKey: garbageKey1,
        successorContentKey: key2,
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
    const { garbageKey1, key2, honestCommitment1, commitment2 } =
      await makeDishonestRotatorInputs(documentId, 10, 99, 20);

    // A dishonest rotator bypasses createDocumentContentKeyPredecessorBridge
    // and seals garbageKey1 under key2 while claiming honestCommitment1.
    const bridgeHeader = {
      version: 1 as const,
      wrappingSuite: DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
      documentId,
      predecessorEpoch: 1,
      predecessorCommitment: honestCommitment1,
      successorEpoch: 2,
      successorCommitment: commitment2,
    };
    const aad = new TextEncoder().encode(
      serializeKeyingCanonicalJson({
        domain: "tearleads.document-content-key-predecessor-bridge.aad",
        payload: bridgeHeader,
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
          ...bridgeHeader,
          iv: bytesToBase64(poisoned.iv),
          wrappedKey: bytesToBase64(poisoned.ciphertext),
        },
        successorContentKey: key2,
        expectedPredecessorCommitment: honestCommitment1,
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });
});
