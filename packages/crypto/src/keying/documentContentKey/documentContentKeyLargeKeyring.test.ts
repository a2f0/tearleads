import { describe, expect, spyOn, test } from "bun:test";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH,
  sealedDocumentContentKeyKeyringBytes,
} from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import { computeKeyingDomainHash } from "../core/canonical";
import { KeyingVerificationError } from "../core/verificationError";
import {
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";
import {
  assertSealedDocumentContentKeyKeyringLength,
  computeDocumentContentKeyKeyringHash,
  normalizeDocumentContentKeyKeyring,
  openDocumentContentKeyKeyring,
  sealDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKeyKeyring";
import { computeDocumentContentKeyPredecessorBridgeHash } from "./documentContentKeyPredecessor";
import type { DocumentContentKeyKeyring } from "./documentContentKeyTypes";
import {
  vectorBase64,
  vectorBridge,
  vectorBytes,
  vectorKeyring,
  vectorUnsignedBundle,
} from "./documentContentKeyVectors.testFixtures";
import { MAX_INLINE_SEALED_LENGTH } from "./documentContentKeyWire";

/*
 * A keyring's sealed text grows by an entry an epoch, and past about 1,500
 * epochs it is longer than a keying request carries. It then crosses into
 * the core in parts, and its hash is taken in pieces. These hold that path to
 * the one a short keyring takes.
 */

/** An epoch whose sealed text crosses in parts: several parts of it. */
const LONG_EPOCH = 3000;

/** The code and message `run` refuses with. */
function refusalOf(run: () => unknown): [string, string] {
  try {
    run();
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return [error.code, error.message];
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

/** The hash the TypeScript took of a normalized keyring, in pieces. */
function keyringHash(keyring: DocumentContentKeyKeyring): Promise<string> {
  return computeKeyingDomainHash(
    "tearleads.keying.document-content-key-keyring",
    { ...keyring },
  );
}

describe("a keyring whose sealed text crosses in parts", () => {
  const long = vectorKeyring(LONG_EPOCH);

  test("is one: its sealed text is several parts long", () => {
    expect(long.sealed.length).toBeGreaterThan(MAX_INLINE_SEALED_LENGTH);
    expect(long.sealed.length).toBeGreaterThan(3 * 64 * 1024);
  });

  test("normalizes to itself and hashes as it does in pieces", async () => {
    expect(normalizeDocumentContentKeyKeyring(long)).toEqual(long);
    expect(Object.keys(normalizeDocumentContentKeyKeyring(long))).toEqual(
      Object.keys(long),
    );
    expect(await computeDocumentContentKeyKeyringHash(long)).toBe(
      await keyringHash(long),
    );
    expect(() =>
      assertSealedDocumentContentKeyKeyringLength(long, LONG_EPOCH),
    ).not.toThrow();
  });

  test("answers as an inline keyring does on either side of the limit", async () => {
    // The last epoch whose sealed text is inline, and the first that is not.
    const lastInline = 1536;
    const inline = vectorKeyring(lastInline);
    const inParts = vectorKeyring(lastInline + 1);
    expect(inline.sealed.length).toBeLessThanOrEqual(MAX_INLINE_SEALED_LENGTH);
    expect(inParts.sealed.length).toBeGreaterThan(MAX_INLINE_SEALED_LENGTH);
    for (const keyring of [inline, inParts]) {
      expect(normalizeDocumentContentKeyKeyring(keyring)).toEqual(keyring);
      expect(await computeDocumentContentKeyKeyringHash(keyring)).toBe(
        await keyringHash(keyring),
      );
    }
  });

  test("is refused for what an inline keyring is refused for", () => {
    const canonical: [string, string] = [
      "invalid_shape",
      "document content-key keyring.sealed must use canonical base64",
    ];
    const length: [string, string] = [
      "invalid_shape",
      "document content-key keyring sealed length does not match its contentKeyEpoch",
    ];
    const refusals: readonly (readonly [string, unknown, [string, string]])[] =
      [
        ["a newline", { ...long, sealed: `${long.sealed}\n` }, canonical],
        [
          "padding inside",
          {
            ...long,
            sealed: `${long.sealed.slice(0, 65532)}AA==${long.sealed.slice(65536)}`,
          },
          canonical,
        ],
        [
          "a character that is no base64, in a late part",
          {
            ...long,
            sealed: `${long.sealed.slice(0, -5)}!${long.sealed.slice(-4)}`,
          },
          canonical,
        ],
        [
          "a lone surrogate",
          { ...long, sealed: `${long.sealed.slice(0, -1)}\ud800` },
          canonical,
        ],
        [
          "a character outside the basic plane across two parts",
          {
            ...long,
            sealed: `${long.sealed.slice(0, 65535)}\u{1f600}${long.sealed.slice(65537)}`,
          },
          canonical,
        ],
        [
          "another epoch's length",
          { ...long, contentKeyEpoch: LONG_EPOCH + 1 },
          length,
        ],
        [
          "four characters too many",
          { ...long, sealed: `AAAA${long.sealed}` },
          length,
        ],
        [
          "an earlier refusal",
          { ...long, sealed: `${long.sealed}\n`, iv: "!" },
          [
            "invalid_shape",
            "document content-key keyring.iv must use canonical base64",
          ],
        ],
        [
          "an extra key",
          { ...long, extra: 1 },
          [
            "invalid_shape",
            "document content-key keyring has unexpected keys: contentKeyCommitment,contentKeyEpoch,documentId,extra,iv,sealed,sealingSuite,version",
          ],
        ],
        [
          "a key that is not enumerable",
          Object.defineProperty({ ...long }, "hidden", { value: 1 }),
          [
            "invalid_shape",
            "document content-key keyring has unexpected keys: contentKeyCommitment,contentKeyEpoch,documentId,hidden,iv,sealed,sealingSuite,version",
          ],
        ],
        [
          "a prototype of its own",
          Object.assign(Object.create({ inherited: 1 }), long),
          [
            "invalid_shape",
            "document content-key keyring must be a plain object",
          ],
        ],
      ];
    for (const [name, keyring, refusal] of refusals) {
      expect(
        refusalOf(() => normalizeDocumentContentKeyKeyring(keyring)),
        name,
      ).toEqual(refusal);
    }
    expect(
      refusalOf(() =>
        assertSealedDocumentContentKeyKeyringLength(long, LONG_EPOCH + 1),
      ),
    ).toEqual(length);
    expect(
      refusalOf(() =>
        assertSealedDocumentContentKeyKeyringLength(
          { ...long, sealed: `${long.sealed}\n` },
          LONG_EPOCH,
        ),
      ),
    ).toEqual(canonical);
  });

  test("reads its sealed text once, as a value or through an accessor", () => {
    for (const keyring of [long, vectorKeyring()]) {
      let reads = 0;
      const accessed = {
        ...keyring,
        get sealed() {
          reads += 1;
          return keyring.sealed;
        },
      };
      expect(normalizeDocumentContentKeyKeyring(accessed)).toEqual(keyring);
      expect(reads).toBe(1);
    }
  });

  test("is refused unmeasured when no epoch seals a text so long", () => {
    const tooLong = "A".repeat(
      MAX_SEALED_DOCUMENT_CONTENT_KEY_KEYRING_BASE64_LENGTH + 4,
    );
    const dispatch = spyOn(defaultCoreTransport, "dispatch");
    try {
      expect(
        refusalOf(() =>
          normalizeDocumentContentKeyKeyring({ ...long, sealed: tooLong }),
        ),
      ).toEqual([
        "invalid_shape",
        "document content-key keyring is larger than a keying request carries",
      ]);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });
});

describe("a bundle whose keyring crosses in parts", () => {
  const signer = generateSigningKeyPair(vectorBytes(32, 101));
  const bridge = vectorBridge(LONG_EPOCH);
  const keyring = vectorKeyring(LONG_EPOCH);

  async function signedInput() {
    const unsigned = vectorUnsignedBundle();
    const bundle = signDocumentContentKeyBundle(
      {
        ...unsigned,
        contentKeyEpoch: LONG_EPOCH,
        predecessorBridgeHash:
          await computeDocumentContentKeyPredecessorBridgeHash(bridge),
        sealedKeyringHash: await computeDocumentContentKeyKeyringHash(keyring),
        signerKeyFingerprint: await toFingerprint(signer.signingPublicKey),
      },
      signer.signingPrivateKey,
    );
    return {
      bundle,
      signerPublicKey: signer.signingPublicKey,
      expectedDocumentId: unsigned.documentId,
      expectedOrganizationId: unsigned.organizationId,
      expectedContentKeyEpoch: LONG_EPOCH,
      expectedContentKeyCommitment: unsigned.contentKeyCommitment,
      predecessorBridge: bridge,
      sealedKeyring: keyring,
    };
  }

  test("is verified against the keyring's hash", async () => {
    const input = await signedInput();
    const verified = await verifyDocumentContentKeyBundle(input);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.bundle).toEqual(input.bundle);
    }
  });

  test("is refused with a keyring that is not the committed one", async () => {
    const input = await signedInput();
    // The same length and shape, and one byte of its sealed keys changed.
    const bytes = base64ToBytes(keyring.sealed);
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
    const substituted = await verifyDocumentContentKeyBundle({
      ...input,
      sealedKeyring: { ...keyring, sealed: bytesToBase64(bytes) },
    });
    expect(substituted.ok).toBe(false);
    if (!substituted.ok) {
      expect(substituted.error.code).toBe("hash_mismatch");
      expect(substituted.error.message).toBe(
        "document content-key bundle sealedKeyringHash does not match sealed keyring",
      );
    }
  });

  test("is refused for its signature before its keyring's hash", async () => {
    const input = await signedInput();
    const other = generateSigningKeyPair(vectorBytes(32, 102));
    const forged = await verifyDocumentContentKeyBundle({
      ...input,
      bundle: {
        ...input.bundle,
        signerKeyFingerprint: await toFingerprint(other.signingPublicKey),
      },
      signerPublicKey: other.signingPublicKey,
      sealedKeyring: { ...keyring, iv: vectorBase64(12, 6) },
    });
    expect(forged.ok).toBe(false);
    if (!forged.ok) {
      expect(forged.error.code).toBe("signature_mismatch");
    }
  });

  /** The methods of the core `run` calls, in order. */
  async function methodsCalled(run: () => Promise<unknown>): Promise<string[]> {
    const methods: string[] = [];
    const dispatch = defaultCoreTransport.dispatch;
    const spy = spyOn(defaultCoreTransport, "dispatch").mockImplementation(
      (request) => {
        // A request starts with its method, read here before the transport
        // has the bytes.
        const text = new TextDecoder().decode(request.subarray(0, 120));
        const method = [
          "MeasureSealedDocumentContentKeyKeyringPart",
          "VerifyDocumentContentKeyBundle",
          "MlDsa87Verify",
        ].find((name) => text.includes(`/${name}`));
        methods.push(method ?? text);
        return dispatch(request);
      },
    );
    try {
      await run();
      return methods;
    } finally {
      spy.mockRestore();
    }
  }

  test("has its keyring measured only once its signature holds", async () => {
    const input = await signedInput();
    const measure = "MeasureSealedDocumentContentKeyKeyringPart";
    expect(
      (await methodsCalled(() => verifyDocumentContentKeyBundle(input))).filter(
        (method) => method === measure,
      ).length,
    ).toBeGreaterThan(3);

    const tampered = base64ToBytes(input.bundle.signature);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    const forged = {
      ...input,
      bundle: { ...input.bundle, signature: bytesToBase64(tampered) },
    };
    expect(
      await methodsCalled(() => verifyDocumentContentKeyBundle(forged)),
    ).toEqual(["VerifyDocumentContentKeyBundle", "MlDsa87Verify"]);
    const unexpected = { ...input, expectedDocumentId: "document-2" };
    expect(
      await methodsCalled(() => verifyDocumentContentKeyBundle(unexpected)),
    ).toEqual(["VerifyDocumentContentKeyBundle"]);
    const refused = await verifyDocumentContentKeyBundle(unexpected);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.error.code).toBe("object_mismatch");
    }
  });
});

test("a keyring long enough to cross in parts is sealed, opened, and hashed", async () => {
  const documentId = "document-long";
  const contentKeyEpoch = 1600;
  const commitmentOf = (contentKey: Uint8Array, epoch: number) =>
    deriveDocumentContentKeyCommitment({
      contentKey,
      contentKeyEpoch: epoch,
      documentId,
    });
  const keyOf = (epoch: number) =>
    Uint8Array.from({ length: 32 }, (_unused, index) =>
      index < 2 ? (epoch >> (8 * index)) & 0xff : index,
    );
  const entries = await Promise.all(
    Array.from({ length: contentKeyEpoch - 1 }, async (_unused, index) => {
      const contentKeyCommitment = await commitmentOf(
        keyOf(index + 1),
        index + 1,
      );
      return verifyDocumentContentKeyKeyringEntry({
        documentId,
        entry: {
          contentKeyEpoch: index + 1,
          contentKeyCommitment,
          keyMaterial: keyOf(index + 1),
        },
        expectedCommitment: contentKeyCommitment,
      });
    }),
  );
  const successorContentKey = keyOf(contentKeyEpoch);
  const keyring = await sealDocumentContentKeyKeyring({
    documentId,
    entries,
    contentKeyEpoch,
    successorContentKey,
    successorContentKeyCommitment: await commitmentOf(
      successorContentKey,
      contentKeyEpoch,
    ),
  });
  expect(base64ToBytes(keyring.sealed).byteLength).toBe(
    sealedDocumentContentKeyKeyringBytes(contentKeyEpoch),
  );
  expect(keyring.sealed.length).toBeGreaterThan(MAX_INLINE_SEALED_LENGTH);
  const opened = await openDocumentContentKeyKeyring({
    contentKeyEpoch,
    keyring,
    successorContentKey,
  });
  expect(opened.length).toBe(contentKeyEpoch - 1);
  expect(opened.at(-1)?.keyMaterial).toEqual(keyOf(contentKeyEpoch - 1));
  expect(await computeDocumentContentKeyKeyringHash(keyring)).toBe(
    await keyringHash(keyring),
  );
});
