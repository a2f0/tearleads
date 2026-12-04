import { describe, expect, test } from "bun:test";
import { bytesToHex } from "../../primitives/hex";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import {
  assertDocumentContentKeyMatchesCommitment,
  deriveDocumentContentKeyCommitment,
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
