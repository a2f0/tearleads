import { describe, expect, test } from "bun:test";
import {
  MAX_CONTAINER_KEY_EPOCH,
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
  MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS,
} from "@tearleads/validators/util";
import { toFingerprint } from "../../primitives/fingerprint";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "../core/verificationError";
import {
  computeDocumentContentKeyBundleTargetEnvelopesHash,
  normalizeSignedDocumentContentKeyBundle,
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import {
  makeBundleTestKey,
  makeEpoch2BundleFixture,
  makeSignedBundleTarget,
} from "./documentContentKeyBundle.testFixtures";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";
import {
  computeDocumentContentKeyKeyringHash,
  sealDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKeyKeyring";
import {
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
} from "./documentContentKeyPredecessor";

describe("documentContentKeyBundle rejections", () => {
  test("rejects substituted target, bridge, and keyring artifacts by hash_mismatch", async () => {
    const fx = await makeEpoch2BundleFixture();
    const baseInput = {
      bundle: fx.signed,
      signerPublicKey: fx.signer.signingPublicKey,
      expectedDocumentId: fx.documentId,
      expectedOrganizationId: fx.organizationId,
      expectedContentKeyEpoch: 2,
      expectedContentKeyCommitment: fx.commitment2,
      expectedLinkSetManifestHash: fx.linkSetManifestHash,
      expectedTargetHash: fx.targetHash,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      targets: [fx.targetA],
      predecessorBridge: fx.bridge,
      sealedKeyring: fx.keyring,
    };

    const swappedTarget = await makeSignedBundleTarget({
      containerId: "container-a",
      containerKeyEpoch: 2,
      containerKeyEpochId: "kek-a-2",
      containerKek: makeBundleTestKey(40),
      containerManifestHash: "c".repeat(64),
      contentKey: makeBundleTestKey(99),
      contentKeyEpoch: 2,
      documentId: fx.documentId,
    });
    const badTargets = await verifyDocumentContentKeyBundle({
      ...baseInput,
      targets: [swappedTarget],
    });
    expect(badTargets.ok).toBe(false);
    if (!badTargets.ok) expect(badTargets.error.code).toBe("hash_mismatch");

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

    // Dishonest signer claims the current targetHash while signing envelopes
    // that wrap to a stale containerKeyEpochId (stale-folder leak attempt).
    const staleTarget = await makeSignedBundleTarget({
      containerId: "container-a",
      containerKeyEpoch: 1,
      containerKeyEpochId: "kek-a-1-stale",
      containerKek: makeBundleTestKey(41),
      containerManifestHash: "d".repeat(64),
      contentKey: fx.key2,
      contentKeyEpoch: 2,
      documentId: fx.documentId,
    });
    const staleTargetEnvelopesHash =
      await computeDocumentContentKeyBundleTargetEnvelopesHash([staleTarget]);
    const mismatchedTargetSetBundle = signDocumentContentKeyBundle(
      {
        version: 1,
        documentId: fx.documentId,
        organizationId: fx.organizationId,
        linkSetManifestHash: fx.linkSetManifestHash,
        targetHash: fx.targetHash,
        contentKeyEpoch: 2,
        contentKeyCommitment: fx.commitment2,
        predecessorBridgeHash:
          await computeDocumentContentKeyPredecessorBridgeHash(fx.bridge),
        sealedKeyringHash: await computeDocumentContentKeyKeyringHash(
          fx.keyring,
        ),
        targetEnvelopesHash: staleTargetEnvelopesHash,
        signerUserId: "user-alice",
        signerDeviceId: "device-alice-1",
        signerKeyFingerprint: await toFingerprint(fx.signer.signingPublicKey),
        signedAt: "2026-12-04T12:06:00.000Z",
      },
      fx.signer.signingPrivateKey,
    );
    const staleEnvelopeResult = await verifyDocumentContentKeyBundle({
      bundle: mismatchedTargetSetBundle,
      signerPublicKey: fx.signer.signingPublicKey,
      expectedDocumentId: fx.documentId,
      expectedOrganizationId: fx.organizationId,
      expectedContentKeyEpoch: 2,
      expectedContentKeyCommitment: fx.commitment2,
      expectedLinkSetManifestHash: fx.linkSetManifestHash,
      expectedTargetHash: fx.targetHash,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      targets: [staleTarget],
      predecessorBridge: fx.bridge,
      sealedKeyring: fx.keyring,
    });
    expect(staleEnvelopeResult.ok).toBe(false);
    if (!staleEnvelopeResult.ok) {
      expect(staleEnvelopeResult.error.code).toBe("hash_mismatch");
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
      expectedTargetHash: fx.targetHash,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      targets: [fx.targetA],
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

  test("rejects epoch/target bounds, empty or duplicate targets, and epoch-1/epoch-2 rule violations", async () => {
    const fx = await makeEpoch2BundleFixture();
    const signerKeyFingerprint = await toFingerprint(
      fx.signer.signingPublicKey,
    );
    const base = {
      version: 1 as const,
      documentId: "doc-rules",
      organizationId: "org-1",
      linkSetManifestHash: "1".repeat(64),
      targetHash: "2".repeat(64),
      contentKeyCommitment: "3".repeat(64),
      targetEnvelopesHash: "4".repeat(64),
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

    await expect(
      computeDocumentContentKeyBundleTargetEnvelopesHash([]),
    ).rejects.toMatchObject({ code: "missing_dependency" });

    await expect(
      computeDocumentContentKeyBundleTargetEnvelopesHash([
        fx.targetA,
        fx.targetA,
      ]),
    ).rejects.toMatchObject({ code: "duplicate_entry" });

    const tooManyTargets = Array.from(
      { length: MAX_DOCUMENT_SYNC_CONTENT_KEY_TARGETS + 1 },
      (_unused, index) => ({
        ...fx.targetA,
        containerId: `container-${index}`,
      }),
    );
    await expect(
      computeDocumentContentKeyBundleTargetEnvelopesHash(tooManyTargets),
    ).rejects.toMatchObject({ code: "invalid_shape" });

    await expect(
      computeDocumentContentKeyBundleTargetEnvelopesHash([
        {
          ...fx.targetA,
          containerKeyEpoch: MAX_CONTAINER_KEY_EPOCH + 1,
        },
      ]),
    ).rejects.toMatchObject({ code: "invalid_shape" });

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
