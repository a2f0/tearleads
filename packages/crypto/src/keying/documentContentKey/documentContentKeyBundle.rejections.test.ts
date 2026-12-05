import { describe, expect, test } from "bun:test";
import {
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "../core/verificationError";
import {
  normalizeSignedDocumentContentKeyBundle,
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import {
  makeBundleTestKey,
  makeEpoch2BundleFixture,
} from "./documentContentKeyBundle.testFixtures";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";
import {
  sealDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKeyKeyring";
import { createDocumentContentKeyPredecessorBridge } from "./documentContentKeyPredecessor";

describe("documentContentKeyBundle rejections", () => {
  test("rejects substituted bridge and keyring artifacts by hash_mismatch", async () => {
    const fx = await makeEpoch2BundleFixture();
    const baseInput = {
      bundle: fx.signed,
      signerPublicKey: fx.signer.signingPublicKey,
      expectedDocumentId: fx.documentId,
      expectedOrganizationId: fx.organizationId,
      expectedContentKeyEpoch: 2,
      expectedContentKeyCommitment: fx.commitment2,
      expectedLinkSetManifestHash: fx.linkSetManifestHash,
      expectedOpeningContainerManifestHashes: fx.openingContainerManifestHashes,
      expectedPredecessorCommitment: fx.commitment1,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: fx.bridge,
      sealedKeyring: fx.keyring,
    };

    const otherBridgeSameEpoch =
      await createDocumentContentKeyPredecessorBridge({
        documentId: fx.documentId,
        predecessorContentKey: fx.key1,
        predecessorEpoch: 1,
        predecessorCommitment: fx.commitment1,
        successorContentKey: fx.key2,
        successorEpoch: 2,
        successorCommitment: fx.commitment2,
      });
    const bridgeHashMismatch = await verifyDocumentContentKeyBundle({
      ...baseInput,
      predecessorBridge: otherBridgeSameEpoch,
    });
    expect(bridgeHashMismatch.ok).toBe(false);
    if (!bridgeHashMismatch.ok) {
      expect(bridgeHashMismatch.error.code).toBe("hash_mismatch");
    }

    const verifiedEntry1 = await verifyDocumentContentKeyKeyringEntry({
      documentId: fx.documentId,
      entry: {
        contentKeyEpoch: 1,
        contentKeyCommitment: fx.commitment1,
        keyMaterial: fx.key1,
      },
      expectedCommitment: fx.commitment1,
    });
    const otherKeyringSameEpoch = await sealDocumentContentKeyKeyring({
      documentId: fx.documentId,
      entries: [verifiedEntry1],
      contentKeyEpoch: 2,
      successorContentKey: fx.key2,
      successorContentKeyCommitment: fx.commitment2,
    });
    const keyringHashMismatch = await verifyDocumentContentKeyBundle({
      ...baseInput,
      sealedKeyring: otherKeyringSameEpoch,
    });
    expect(keyringHashMismatch.ok).toBe(false);
    if (!keyringHashMismatch.ok) {
      expect(keyringHashMismatch.error.code).toBe("hash_mismatch");
    }
  });

  test("rejects bridge and keyring belonging to another document, epoch, or commitment with object_mismatch", async () => {
    const fx = await makeEpoch2BundleFixture();
    const otherDoc = await makeEpoch2BundleFixture("doc-other");
    const baseInput = {
      bundle: fx.signed,
      signerPublicKey: fx.signer.signingPublicKey,
      expectedDocumentId: fx.documentId,
      expectedOrganizationId: fx.organizationId,
      expectedContentKeyEpoch: 2,
      expectedContentKeyCommitment: fx.commitment2,
      expectedLinkSetManifestHash: fx.linkSetManifestHash,
      expectedOpeningContainerManifestHashes: fx.openingContainerManifestHashes,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: fx.bridge,
      sealedKeyring: fx.keyring,
    };

    const epoch3Bridge = await createDocumentContentKeyPredecessorBridge({
      documentId: fx.documentId,
      predecessorContentKey: fx.key2,
      predecessorEpoch: 2,
      predecessorCommitment: fx.commitment2,
      successorContentKey: fx.key3,
      successorEpoch: 3,
      successorCommitment: fx.commitment3,
    });
    const verifiedEntry1 = await verifyDocumentContentKeyKeyringEntry({
      documentId: fx.documentId,
      entry: {
        contentKeyEpoch: 1,
        contentKeyCommitment: fx.commitment1,
        keyMaterial: fx.key1,
      },
      expectedCommitment: fx.commitment1,
    });
    const verifiedEntry2 = await verifyDocumentContentKeyKeyringEntry({
      documentId: fx.documentId,
      entry: {
        contentKeyEpoch: 2,
        contentKeyCommitment: fx.commitment2,
        keyMaterial: fx.key2,
      },
      expectedCommitment: fx.commitment2,
    });
    const epoch3Keyring = await sealDocumentContentKeyKeyring({
      documentId: fx.documentId,
      entries: [verifiedEntry1, verifiedEntry2],
      contentKeyEpoch: 3,
      successorContentKey: fx.key3,
      successorContentKeyCommitment: fx.commitment3,
    });

    const altKey2 = makeBundleTestKey(77);
    const altCommitment2 = await deriveDocumentContentKeyCommitment({
      contentKey: altKey2,
      contentKeyEpoch: 2,
      documentId: fx.documentId,
    });
    const wrongCommitmentBridge =
      await createDocumentContentKeyPredecessorBridge({
        documentId: fx.documentId,
        predecessorContentKey: fx.key1,
        predecessorEpoch: 1,
        predecessorCommitment: fx.commitment1,
        successorContentKey: altKey2,
        successorEpoch: 2,
        successorCommitment: altCommitment2,
      });
    const wrongCommitmentKeyring = await sealDocumentContentKeyKeyring({
      documentId: fx.documentId,
      entries: [verifiedEntry1],
      contentKeyEpoch: 2,
      successorContentKey: altKey2,
      successorContentKeyCommitment: altCommitment2,
    });

    const cases = [
      {
        name: "bridge for wrong document",
        input: { ...baseInput, predecessorBridge: otherDoc.bridge },
      },
      {
        name: "keyring for wrong document",
        input: { ...baseInput, sealedKeyring: otherDoc.keyring },
      },
      {
        name: "bridge for wrong epoch",
        input: { ...baseInput, predecessorBridge: epoch3Bridge },
      },
      {
        name: "keyring for wrong epoch",
        input: { ...baseInput, sealedKeyring: epoch3Keyring },
      },
      {
        name: "bridge for wrong commitment",
        input: { ...baseInput, predecessorBridge: wrongCommitmentBridge },
      },
      {
        name: "keyring for wrong commitment",
        input: { ...baseInput, sealedKeyring: wrongCommitmentKeyring },
      },
    ];

    for (const testCase of cases) {
      const result = await verifyDocumentContentKeyBundle(testCase.input);
      expect(result.ok, testCase.name).toBe(false);
      if (!result.ok) {
        expect(result.error.code, testCase.name).toBe("object_mismatch");
      }
    }
  });

  test("rejects epoch/opening-manifest bounds, unsorted or duplicate hashes, and epoch-1/epoch-2 rule violations", async () => {
    const fx = await makeEpoch2BundleFixture();
    const signerKeyFingerprint = await toFingerprint(
      fx.signer.signingPublicKey,
    );
    const base = {
      version: 1 as const,
      documentId: "doc-rules",
      organizationId: "org-1",
      linkSetManifestHash: "1".repeat(64),
      openingContainerManifestHashes: ["2".repeat(64)],
      authorizingManifestHashes: ["2".repeat(64)],
      contentKeyCommitment: "3".repeat(64),
      signerUserId: "user-alice",
      signerDeviceId: "device-1",
      signerKeyFingerprint,
      signedAt: "2026-12-04T12:10:00.000Z",
    };

    const assertThrowsCode = (
      fn: () => unknown,
      code: KeyingVerificationCode,
    ) => {
      try {
        fn();
        throw new Error(`Expected KeyingVerificationError(${code})`);
      } catch (error) {
        expect(error).toBeInstanceOf(KeyingVerificationError);
        if (error instanceof KeyingVerificationError) {
          expect(error.code).toBe(code);
        }
      }
    };

    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: 1,
            predecessorBridgeHash: "5".repeat(64),
            sealedKeyringHash: "6".repeat(64),
          },
          fx.signer.signingPrivateKey,
        ),
      "invalid_shape",
    );

    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: 2,
            predecessorBridgeHash: null,
            sealedKeyringHash: null,
          },
          fx.signer.signingPrivateKey,
        ),
      "missing_dependency",
    );

    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: MAX_DOCUMENT_CONTENT_KEY_EPOCH + 1,
            predecessorBridgeHash: "5".repeat(64),
            sealedKeyringHash: "6".repeat(64),
          },
          fx.signer.signingPrivateKey,
        ),
      "invalid_shape",
    );

    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: 1,
            openingContainerManifestHashes: [],
            predecessorBridgeHash: null,
            sealedKeyringHash: null,
          },
          fx.signer.signingPrivateKey,
        ),
      "missing_dependency",
    );

    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: 1,
            openingContainerManifestHashes: ["a".repeat(64), "a".repeat(64)],
            predecessorBridgeHash: null,
            sealedKeyringHash: null,
          },
          fx.signer.signingPrivateKey,
        ),
      "duplicate_entry",
    );

    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: 1,
            openingContainerManifestHashes: ["b".repeat(64), "a".repeat(64)],
            predecessorBridgeHash: null,
            sealedKeyringHash: null,
          },
          fx.signer.signingPrivateKey,
        ),
      "invalid_shape",
    );

    const tooManyOpeningHashes = Array.from(
      { length: MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS + 1 },
      (_unused, index) => index.toString(16).padStart(64, "0"),
    );
    assertThrowsCode(
      () =>
        signDocumentContentKeyBundle(
          {
            ...base,
            contentKeyEpoch: 1,
            openingContainerManifestHashes: tooManyOpeningHashes,
            predecessorBridgeHash: null,
            sealedKeyringHash: null,
          },
          fx.signer.signingPrivateKey,
        ),
      "invalid_shape",
    );

    expect(() =>
      normalizeSignedDocumentContentKeyBundle({
        ...fx.signed,
        extraField: "unexpected",
      }),
    ).toThrow(/unexpected keys/i);

    expect(() =>
      normalizeSignedDocumentContentKeyBundle({
        ...fx.signed,
        version: 2,
      }),
    ).toThrow(/version must be 1/i);
  });
});
