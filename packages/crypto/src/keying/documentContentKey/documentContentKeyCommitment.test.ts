import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { bytesToHex } from "../../primitives/hex";
import { encryptWithDek } from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import {
  assertDocumentContentKeyMatchesCommitment,
  deriveDocumentContentKeyArtifactSealKey,
  deriveDocumentContentKeyCommitment,
  openDocumentContentKeyArtifact,
  withDocumentContentKeyArtifactSealKey,
} from "./documentContentKeyCommitment";

function makeKey(seed: number): Uint8Array {
  return Uint8Array.from(
    { length: 32 },
    (_unused, index) => (seed + index * 7) % 256,
  );
}

describe("documentContentKeyCommitment", () => {
  test("matches the canonical HKDF-SHA-256 commitment derivation byte for byte", async () => {
    const contentKey = makeKey(13);
    const documentId = "doc-commitment-1";
    const contentKeyEpoch = 3;

    const derived = await deriveDocumentContentKeyCommitment({
      contentKey,
      contentKeyEpoch,
      documentId,
    });

    // Independent reference derivation matching client-sdk's contentKeyCommitment.ts.
    const encoder = new TextEncoder();
    const material = await crypto.subtle.importKey(
      "raw",
      contentKey.slice(),
      "HKDF",
      false,
      ["deriveBits"],
    );
    const expected = bytesToHex(
      new Uint8Array(
        await crypto.subtle.deriveBits(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: encoder.encode("tearleads.document.content-record-hkdf-salt"),
            info: encoder.encode(
              serializeKeyingCanonicalJson({
                domain: "tearleads.document.content-key-commitment",
                payload: {
                  version: 1,
                  objectKind: "document",
                  objectId: documentId,
                  contentKeyEpoch,
                },
              }),
            ),
          },
          material,
          256,
        ),
      ),
    );

    expect(derived).toBe(expected);
    expect(derived).toMatch(/^[0-9a-f]{64}$/);
  });

  test("distinguishes keys, epochs, and documents and fails closed on mismatch", async () => {
    const key1 = makeKey(1);
    const key2 = makeKey(2);
    const commitment = await deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId: "doc-a",
    });

    await expect(
      assertDocumentContentKeyMatchesCommitment({
        contentKey: key1,
        contentKeyCommitment: commitment,
        contentKeyEpoch: 1,
        documentId: "doc-a",
      }),
    ).resolves.toBeUndefined();

    await expect(
      assertDocumentContentKeyMatchesCommitment({
        contentKey: key2,
        contentKeyCommitment: commitment,
        contentKeyEpoch: 1,
        documentId: "doc-a",
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      assertDocumentContentKeyMatchesCommitment({
        contentKey: key1,
        contentKeyCommitment: commitment,
        contentKeyEpoch: 2,
        documentId: "doc-a",
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      assertDocumentContentKeyMatchesCommitment({
        contentKey: key1,
        contentKeyCommitment: commitment,
        contentKeyEpoch: 1,
        documentId: "doc-b",
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });

  test("rejects malformed inputs", async () => {
    await expect(
      deriveDocumentContentKeyCommitment({
        contentKey: new Uint8Array(16),
        contentKeyEpoch: 1,
        documentId: "doc-a",
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      deriveDocumentContentKeyCommitment({
        contentKey: makeKey(1),
        contentKeyEpoch: 0,
        documentId: "doc-a",
      }),
    ).rejects.toThrow(KeyingVerificationError);

    await expect(
      deriveDocumentContentKeyCommitment({
        contentKey: makeKey(1),
        contentKeyEpoch: 1,
        documentId: "",
      }),
    ).rejects.toThrow(KeyingVerificationError);
  });
});

describe("documentContentKeyArtifactSealKey", () => {
  const sealKeyOf = {
    contentKey: makeKey(13),
    contentKeyEpoch: 3,
    documentId: "doc-seal-1",
    purpose: "keyring",
  } as const;

  test("is zeroed once its use ends, whether that succeeds or fails", async () => {
    const lent: Uint8Array[] = [];
    const expected = deriveDocumentContentKeyArtifactSealKey(sealKeyOf);
    const answer = await withDocumentContentKeyArtifactSealKey(
      sealKeyOf,
      async (sealKey) => {
        lent.push(sealKey);
        return bytesToHex(sealKey);
      },
    );
    expect(answer).toBe(bytesToHex(expected));
    await expect(
      withDocumentContentKeyArtifactSealKey(sealKeyOf, async (sealKey) => {
        lent.push(sealKey);
        throw new Error("the use failed");
      }),
    ).rejects.toThrow("the use failed");
    expect(lent).toEqual([new Uint8Array(32), new Uint8Array(32)]);
  });

  test("opens only what was sealed under the same additional data", async () => {
    const additionalData = new Uint8Array([1, 2, 3]);
    const plaintext = new Uint8Array([4, 5, 6]);
    const sealed = await withDocumentContentKeyArtifactSealKey(
      sealKeyOf,
      (sealKey) => encryptWithDek(plaintext, sealKey, additionalData),
    );
    const open = (data: Uint8Array) =>
      openDocumentContentKeyArtifact(
        "an artifact",
        sealKeyOf,
        {
          iv: bytesToBase64(sealed.iv),
          ciphertext: bytesToBase64(sealed.ciphertext),
        },
        data,
      );

    expect(bytesToHex(await open(additionalData))).toBe(bytesToHex(plaintext));
    await expect(open(new Uint8Array([1, 2, 4]))).rejects.toMatchObject({
      code: "hash_mismatch",
      message:
        "an artifact does not authenticate for its document and content-key epoch",
    });
  });
});
