import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { hexToBytes } from "../../primitives/hex";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";
import {
  assertSealedDocumentContentKeyKeyringLength,
  computeDocumentContentKeyKeyringHash,
  expectedSealedDocumentContentKeyKeyringBytes,
  openDocumentContentKeyKeyring,
  sealDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKeyKeyring";
import {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  type DocumentContentKeyKeyringEntry,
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
  const entries: DocumentContentKeyKeyringEntry[] = [];
  for (let epoch = 1; epoch < count; epoch += 1) {
    const keyMaterial = keys[epoch - 1];
    const contentKeyCommitment = commitments[epoch - 1];
    if (!keyMaterial || !contentKeyCommitment) {
      throw new Error("Expected generated epoch entry");
    }
    entries.push({
      contentKeyEpoch: epoch,
      contentKeyCommitment,
      keyMaterial,
    });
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
      await expect(
        verifyDocumentContentKeyKeyringEntry({
          documentId,
          entry,
          expectedCommitment: original.contentKeyCommitment,
        }),
      ).resolves.toBeUndefined();
    }
  });

  test("rejects wrong epoch length, key reuse, wrong entry count, and wrong sealing key", async () => {
    const documentId = "doc-keyring-2";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 3);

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
    const encrypted = await encryptWithDek(plaintext, successorContentKey, aad);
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
    const selfConsistentWrongKeyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries: [
        {
          contentKeyEpoch: 1,
          contentKeyCommitment: garbageCommitment,
          keyMaterial: garbageKey,
        },
      ],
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

  test("sealDocumentContentKeyKeyring with verifyEntryCommitments=false still enforces shape and commitment hex", async () => {
    const documentId = "doc-keyring-preverified";
    const { entries, successorContentKey, successorContentKeyCommitment } =
      await makeEpochEntries(documentId, 3);

    const keyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries,
      contentKeyEpoch: 3,
      successorContentKey,
      successorContentKeyCommitment,
      verifyEntryCommitments: false,
    });
    const opened = await openDocumentContentKeyKeyring({
      contentKeyEpoch: 3,
      keyring,
      successorContentKey,
    });
    expect(opened).toHaveLength(2);

    const first = entries[0];
    const second = entries[1];
    if (!first || !second) throw new Error("Expected entries");
    await expect(
      sealDocumentContentKeyKeyring({
        documentId,
        entries: [{ ...first, contentKeyCommitment: "not-hex" }, second],
        contentKeyEpoch: 3,
        successorContentKey,
        successorContentKeyCommitment,
        verifyEntryCommitments: false,
      }),
    ).rejects.toMatchObject({
      code: "hash_mismatch",
    });
  });
});
