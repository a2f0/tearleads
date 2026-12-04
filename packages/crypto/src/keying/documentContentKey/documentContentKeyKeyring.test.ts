import { describe, expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { hexToBytes } from "../../primitives/hex";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import {
  deriveDocumentContentKeyArtifactSealKey,
  deriveDocumentContentKeyCommitment,
} from "./documentContentKeyCommitment";
import {
  assertSealedDocumentContentKeyKeyringLength,
  computeDocumentContentKeyKeyringHash,
  expectedSealedDocumentContentKeyKeyringBytes,
  normalizeDocumentContentKeyKeyring,
  openDocumentContentKeyKeyring,
  sealDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKeyKeyring";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "./documentContentKeyTypes";

function makeKey(seed: number): Uint8Array {
  return Uint8Array.from(
    { length: 32 },
    (_unused, index) => (seed + index * 13) % 256,
  );
}

async function makeEpochEntries(documentId: string, count: number) {
  const keys: Uint8Array[] = [];
  const commitments: string[] = [];
  for (let epoch = 1; epoch <= count; epoch += 1) {
    const key = makeKey(epoch * 3);
    keys.push(key);
    commitments.push(
      await deriveDocumentContentKeyCommitment({
        contentKey: key,
        contentKeyEpoch: epoch,
        documentId,
      }),
    );
  }
  const entries: VerifiedDocumentContentKeyKeyringEntry[] = [];
  for (let epoch = 1; epoch < count; epoch += 1) {
    const keyMaterial = keys[epoch - 1];
    const contentKeyCommitment = commitments[epoch - 1];
    if (!keyMaterial || !contentKeyCommitment) {
      throw new Error("Expected generated epoch entry");
    }
    entries.push(
      await verifyDocumentContentKeyKeyringEntry({
        documentId,
        entry: {
          contentKeyEpoch: epoch,
          contentKeyCommitment,
          keyMaterial,
        },
        expectedCommitment: contentKeyCommitment,
      }),
    );
  }
  const lastKey = keys[count - 1];
  const lastCommitment = commitments[count - 1];
  if (!lastKey || !lastCommitment) {
    throw new Error("Expected current epoch");
  }
  return {
    entries,
    successorContentKey: lastKey,
    successorContentKeyCommitment: lastCommitment,
  };
}

describe("documentContentKeyKeyring", () => {
  test("seals, enforces exact length, hashes, opens, and verifies every historical DEK", async () => {
    const documentId = "doc-keyring-1";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 4);

    const keyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries,
      contentKeyEpoch: 4,
      successorContentKey,
      successorContentKeyCommitment,
    });

    expect(expectedSealedDocumentContentKeyKeyringBytes(4)).toBe(
      8 + 3 * 64 + 16,
    );
    assertSealedDocumentContentKeyKeyringLength(keyring, 4);
    expect(await computeDocumentContentKeyKeyringHash(keyring)).toMatch(
      /^[0-9a-f]{64}$/,
    );

    const opened = await openDocumentContentKeyKeyring({
      contentKeyEpoch: 4,
      keyring,
      successorContentKey,
    });
    expect(opened).toHaveLength(3);
    for (const [index, entry] of opened.entries()) {
      const original = entries[index];
      if (!original) throw new Error("Missing original entry");
      expect(entry.contentKeyEpoch).toBe(index + 1);
      expect(entry.contentKeyCommitment).toBe(original.contentKeyCommitment);
      expect(entry.keyMaterial).toEqual(original.keyMaterial);
      const verified = await verifyDocumentContentKeyKeyringEntry({
        documentId,
        entry,
        expectedCommitment: original.contentKeyCommitment,
      });
      expect(verified.contentKeyEpoch).toBe(index + 1);
      expect(verified.contentKeyCommitment).toBe(original.contentKeyCommitment);
    }
  });

  test("rejects wrong epoch length, key reuse, tampered ciphertext, bad IV, wrong entry count, and wrong sealing key", async () => {
    const documentId = "doc-keyring-2";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 3);
    const first = entries[0];
    const second = entries[1];
    if (!first || !second) throw new Error("Expected entries");

    const keyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries,
      contentKeyEpoch: 3,
      successorContentKey,
      successorContentKeyCommitment,
    });

    expect(() =>
      assertSealedDocumentContentKeyKeyringLength(keyring, 4),
    ).toThrow(KeyingVerificationError);

    expect(() =>
      normalizeDocumentContentKeyKeyring({
        ...keyring,
        iv: bytesToBase64(new Uint8Array(8)),
      }),
    ).toThrow(KeyingVerificationError);

    // Tampered sealed ciphertext normalizes AEAD failure to KeyingVerificationError.
    const flipped = base64ToBytes(keyring.sealed);
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    await expect(
      openDocumentContentKeyKeyring({
        contentKeyEpoch: 3,
        keyring: { ...keyring, sealed: bytesToBase64(flipped) },
        successorContentKey,
      }),
    ).rejects.toMatchObject({ code: "hash_mismatch" });

    // Key reuse across two predecessor entries.
    const reusedCommitmentEpoch2 = await deriveDocumentContentKeyCommitment({
      contentKey: first.keyMaterial,
      contentKeyEpoch: 2,
      documentId,
    });
    const reusedEntryEpoch2 = await verifyDocumentContentKeyKeyringEntry({
      documentId,
      entry: {
        contentKeyEpoch: 2,
        contentKeyCommitment: reusedCommitmentEpoch2,
        keyMaterial: first.keyMaterial,
      },
      expectedCommitment: reusedCommitmentEpoch2,
    });
    await expect(
      sealDocumentContentKeyKeyring({
        documentId,
        entries: [first, reusedEntryEpoch2],
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment,
      }),
    ).rejects.toMatchObject({ code: "key_epoch_reuse" });

    // Key reuse between an entry and successorContentKey.
    const successorReusedAtEpoch2 = await deriveDocumentContentKeyCommitment({
      contentKey: successorContentKey,
      contentKeyEpoch: 2,
      documentId,
    });
    const successorReusedEntry = await verifyDocumentContentKeyKeyringEntry({
      documentId,
      entry: {
        contentKeyEpoch: 2,
        contentKeyCommitment: successorReusedAtEpoch2,
        keyMaterial: successorContentKey,
      },
      expectedCommitment: successorReusedAtEpoch2,
    });
    await expect(
      sealDocumentContentKeyKeyring({
        documentId,
        entries: [first, successorReusedEntry],
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment,
      }),
    ).rejects.toMatchObject({ code: "key_epoch_reuse" });

    await expect(
      openDocumentContentKeyKeyring({
        contentKeyEpoch: 3,
        keyring,
        successorContentKey: makeKey(200),
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      sealDocumentContentKeyKeyring({
        documentId,
        entries: entries.slice(0, 1),
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment,
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });

  test("verifyDocumentContentKeyKeyringEntry catches a poisoned entry sealed by a dishonest rotator", async () => {
    const documentId = "doc-keyring-poisoned";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 2);
    const honestEntry = entries[0];
    if (!honestEntry) throw new Error("Expected epoch 1 entry");

    // Dishonest rotator seals wrong 32-byte key material under honest commitment.
    const plaintext = new Uint8Array(8 + 64);
    const view = new DataView(plaintext.buffer);
    view.setUint32(0, 1);
    view.setUint32(4, 1);
    plaintext.set(hexToBytes(honestEntry.contentKeyCommitment), 8);
    plaintext.set(makeKey(250), 8 + 32);

    const aad = new TextEncoder().encode(
      serializeKeyingCanonicalJson({
        domain: "tearleads.document-content-key-keyring.aad",
        payload: {
          version: 1,
          sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
          documentId,
          contentKeyEpoch: 2,
          contentKeyCommitment: successorContentKeyCommitment,
        },
      }),
    );
    const sealKey = deriveDocumentContentKeyArtifactSealKey({
      contentKey: successorContentKey,
      contentKeyEpoch: 2,
      documentId,
      purpose: "keyring",
    });
    const encrypted = await encryptWithDek(plaintext, sealKey, aad);
    const opened = await openDocumentContentKeyKeyring({
      contentKeyEpoch: 2,
      keyring: {
        version: 1,
        sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
        documentId,
        contentKeyEpoch: 2,
        contentKeyCommitment: successorContentKeyCommitment,
        iv: bytesToBase64(encrypted.iv),
        sealed: bytesToBase64(encrypted.ciphertext),
      },
      successorContentKey,
    });
    const poisonedEntry = opened[0];
    if (!poisonedEntry) throw new Error("Expected poisoned entry");

    await expect(
      verifyDocumentContentKeyKeyringEntry({
        documentId,
        entry: poisonedEntry,
        expectedCommitment: honestEntry.contentKeyCommitment,
      }),
    ).rejects.toThrow(KeyingVerificationError);

    // Unsupported plaintext format version and wrong entry count fail closed.
    const badVersionPlaintext = plaintext.slice();
    new DataView(badVersionPlaintext.buffer).setUint32(0, 99);
    const badVersionEnc = await encryptWithDek(
      badVersionPlaintext,
      sealKey,
      aad,
    );
    await expect(
      openDocumentContentKeyKeyring({
        contentKeyEpoch: 2,
        keyring: {
          version: 1,
          sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
          documentId,
          contentKeyEpoch: 2,
          contentKeyCommitment: successorContentKeyCommitment,
          iv: bytesToBase64(badVersionEnc.iv),
          sealed: bytesToBase64(badVersionEnc.ciphertext),
        },
        successorContentKey,
      }),
    ).rejects.toMatchObject({ code: "invalid_shape" });

    const badCountPlaintext = plaintext.slice();
    new DataView(badCountPlaintext.buffer).setUint32(4, 2);
    const badCountEnc = await encryptWithDek(badCountPlaintext, sealKey, aad);
    await expect(
      openDocumentContentKeyKeyring({
        contentKeyEpoch: 2,
        keyring: {
          version: 1,
          sealingSuite: DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
          documentId,
          contentKeyEpoch: 2,
          contentKeyCommitment: successorContentKeyCommitment,
          iv: bytesToBase64(badCountEnc.iv),
          sealed: bytesToBase64(badCountEnc.ciphertext),
        },
        successorContentKey,
      }),
    ).rejects.toMatchObject({ code: "invalid_shape" });
  });

  test("verifyDocumentContentKeyKeyringEntry catches a self-consistent-but-wrong entry via expectedCommitment", async () => {
    const documentId = "doc-keyring-self-consistent-poison";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 2);
    const honestEntry = entries[0];
    if (!honestEntry) throw new Error("Expected epoch 1 entry");

    const garbageKey = makeKey(249);
    const garbageCommitment = await deriveDocumentContentKeyCommitment({
      contentKey: garbageKey,
      contentKeyEpoch: 1,
      documentId,
    });

    // Dishonest rotator seals a self-consistent garbage key + garbage
    // commitment so the entry passes internal key-vs-commitment verification.
    const verifiedGarbageEntry = await verifyDocumentContentKeyKeyringEntry({
      documentId,
      entry: {
        contentKeyEpoch: 1,
        contentKeyCommitment: garbageCommitment,
        keyMaterial: garbageKey,
      },
      expectedCommitment: garbageCommitment,
    });
    const selfConsistentWrongKeyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries: [verifiedGarbageEntry],
      contentKeyEpoch: 2,
      successorContentKey,
      successorContentKeyCommitment,
    });

    const opened = await openDocumentContentKeyKeyring({
      contentKeyEpoch: 2,
      keyring: selfConsistentWrongKeyring,
      successorContentKey,
    });
    const forgedEntry = opened[0];
    if (!forgedEntry) throw new Error("Expected forged entry");

    await expect(
      verifyDocumentContentKeyKeyringEntry({
        documentId,
        entry: forgedEntry,
        expectedCommitment: honestEntry.contentKeyCommitment,
      }),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
    });
  });

  test("sealDocumentContentKeyKeyring accepts verified-branded entries for the same document and rejects cross-document reuse", async () => {
    const documentId = "doc-keyring-preverified";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 3);

    const verifiedEntries = await Promise.all(
      entries.map((entry) =>
        verifyDocumentContentKeyKeyringEntry({
          documentId,
          entry,
          expectedCommitment: entry.contentKeyCommitment,
        }),
      ),
    );
    const keyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries: verifiedEntries,
      contentKeyEpoch: 3,
      successorContentKey,
      successorContentKeyCommitment,
    });
    const opened = await openDocumentContentKeyKeyring({
      contentKeyEpoch: 3,
      keyring,
      successorContentKey,
    });
    expect(opened).toHaveLength(2);

    // Verified entries minted for `documentId` do NOT bypass commitment checks
    // if passed when sealing another document's keyring.
    const otherDocId = "doc-keyring-other";
    const otherSuccessorCommitment = await deriveDocumentContentKeyCommitment({
      contentKey: successorContentKey,
      contentKeyEpoch: 3,
      documentId: otherDocId,
    });
    await expect(
      sealDocumentContentKeyKeyring({
        documentId: otherDocId,
        entries: verifiedEntries,
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment: otherSuccessorCommitment,
      }),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
    });

    // Spreading a verified entry to substitute keyMaterial must NOT bypass
    // commitment verification.
    const firstVerified = verifiedEntries[0];
    const secondVerified = verifiedEntries[1];
    if (!firstVerified || !secondVerified) {
      throw new Error("Expected verified entries");
    }
    const forgedSpread = {
      ...firstVerified,
      keyMaterial: makeKey(211),
    };
    await expect(
      sealDocumentContentKeyKeyring({
        documentId,
        entries: [forgedSpread, secondVerified],
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment,
      }),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
    });

    // Mutating keyMaterial in place after verification must NOT seal zeroed or
    // altered bytes unchecked.
    const mutableEntry = await verifyDocumentContentKeyKeyringEntry({
      documentId,
      entry: {
        contentKeyEpoch: firstVerified.contentKeyEpoch,
        contentKeyCommitment: firstVerified.contentKeyCommitment,
        keyMaterial: firstVerified.keyMaterial.slice(),
      },
      expectedCommitment: firstVerified.contentKeyCommitment,
    });
    mutableEntry.keyMaterial.fill(0);
    await expect(
      sealDocumentContentKeyKeyring({
        documentId,
        entries: [mutableEntry, secondVerified],
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment,
      }),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
    });
  });
});
