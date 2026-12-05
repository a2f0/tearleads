import { describe, expect, test } from "bun:test";
import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import type { KeyingVerificationCode } from "../core/verificationError";
import {
  computeDocumentContentKeyBundleHash,
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import {
  makeBundleTestKey,
  makeEpoch2BundleFixture,
} from "./documentContentKeyBundle.testFixtures";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";

describe("documentContentKeyBundle", () => {
  test("signs and verifies an epoch-1 device-signed bundle citing two opening folders", async () => {
    const signer = generateSigningKeyPair(makeBundleTestKey(101));
    const signerKeyFingerprint = await toFingerprint(signer.signingPublicKey);
    const documentId = "doc-bundle-1";
    const organizationId = "org-1";
    const linkSetManifestHash = "1".repeat(64);
    const openingContainerManifestHashes = ["a".repeat(64), "b".repeat(64)];
    const authorizingManifestHashes = ["a".repeat(64)];
    const key1 = makeBundleTestKey(1);
    const commitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });

    const signed = signDocumentContentKeyBundle(
      {
        version: 1,
        documentId,
        organizationId,
        linkSetManifestHash,
        openingContainerManifestHashes,
        authorizingManifestHashes,
        contentKeyEpoch: 1,
        contentKeyCommitment: commitment1,
        predecessorBridgeHash: null,
        sealedKeyringHash: null,
        signerUserId: "user-alice",
        signerDeviceId: "device-alice-1",
        signerKeyFingerprint,
        signedAt: "2026-12-04T12:00:00.000Z",
      },
      signer.signingPrivateKey,
    );

    const verified = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      expectedDocumentId: documentId,
      expectedOrganizationId: organizationId,
      expectedContentKeyEpoch: 1,
      expectedContentKeyCommitment: commitment1,
      expectedLinkSetManifestHash: linkSetManifestHash,
      expectedOpeningContainerManifestHashes: ["b".repeat(64), "a".repeat(64)],
      expectedAuthorizingManifestHashes: authorizingManifestHashes,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: null,
      sealedKeyring: null,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.bundleHash).toBe(
        await computeDocumentContentKeyBundleHash(signed),
      );
    }

    // Rejects non-null bridge or keyring accompanying an epoch-1 bundle.
    const epoch2 = await makeEpoch2BundleFixture(documentId);
    const unexpectedBridge = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      expectedDocumentId: documentId,
      expectedOrganizationId: organizationId,
      expectedContentKeyEpoch: 1,
      expectedContentKeyCommitment: commitment1,
      expectedLinkSetManifestHash: linkSetManifestHash,
      expectedOpeningContainerManifestHashes: openingContainerManifestHashes,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: epoch2.bridge,
      sealedKeyring: null,
    });
    expect(unexpectedBridge.ok).toBe(false);
    if (!unexpectedBridge.ok) {
      expect(unexpectedBridge.error.code).toBe("invalid_shape");
    }

    const unexpectedKeyring = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      expectedDocumentId: documentId,
      expectedOrganizationId: organizationId,
      expectedContentKeyEpoch: 1,
      expectedContentKeyCommitment: commitment1,
      expectedLinkSetManifestHash: linkSetManifestHash,
      expectedOpeningContainerManifestHashes: openingContainerManifestHashes,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: null,
      sealedKeyring: epoch2.keyring,
    });
    expect(unexpectedKeyring.ok).toBe(false);
    if (!unexpectedKeyring.ok) {
      expect(unexpectedKeyring.error.code).toBe("invalid_shape");
    }
  });

  test("verifies epoch-2 bundle, optional dek-log keyring omission, and expected binding rejections", async () => {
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
      expectedAuthorizingManifestHashes: fx.authorizingManifestHashes,
      expectedPredecessorCommitment: fx.commitment1,
      expectedSignerUserId: "user-alice",
      expectedSignerDeviceId: "device-alice-1",
      predecessorBridge: fx.bridge,
      sealedKeyring: fx.keyring,
    };

    expect((await verifyDocumentContentKeyBundle(baseInput)).ok).toBe(true);

    // dek-log entries omit sealedKeyring when keyringForEpoch targets another epoch.
    const withoutKeyringAllowed = await verifyDocumentContentKeyBundle({
      ...baseInput,
      requireSealedKeyring: false,
      sealedKeyring: null,
    });
    expect(withoutKeyringAllowed.ok).toBe(true);

    const cases: Array<{
      name: string;
      input: Parameters<typeof verifyDocumentContentKeyBundle>[0];
      code: KeyingVerificationCode;
    }> = [
      {
        name: "wrong signer",
        input: {
          ...baseInput,
          signerPublicKey: fx.otherSigner.signingPublicKey,
        },
        code: "signer_mismatch",
      },
      {
        name: "expectedSignerUserId mismatch",
        input: { ...baseInput, expectedSignerUserId: "user-bob" },
        code: "signer_mismatch",
      },
      {
        name: "expectedSignerDeviceId mismatch",
        input: { ...baseInput, expectedSignerDeviceId: "device-alice-2" },
        code: "signer_mismatch",
      },
      {
        name: "expectedDocumentId mismatch",
        input: { ...baseInput, expectedDocumentId: "doc-other" },
        code: "object_mismatch",
      },
      {
        name: "expectedOrganizationId mismatch",
        input: { ...baseInput, expectedOrganizationId: "org-other" },
        code: "object_mismatch",
      },
      {
        name: "expectedContentKeyEpoch rollback",
        input: { ...baseInput, expectedContentKeyEpoch: 3 },
        code: "rollback",
      },
      {
        name: "expectedContentKeyEpoch ahead",
        input: { ...baseInput, expectedContentKeyEpoch: 1 },
        code: "object_mismatch",
      },
      {
        name: "expectedContentKeyCommitment mismatch",
        input: { ...baseInput, expectedContentKeyCommitment: fx.commitment1 },
        code: "hash_mismatch",
      },
      {
        name: "expectedLinkSetManifestHash mismatch",
        input: { ...baseInput, expectedLinkSetManifestHash: "f".repeat(64) },
        code: "hash_mismatch",
      },
      {
        name: "expectedOpeningContainerManifestHashes mismatch",
        input: {
          ...baseInput,
          expectedOpeningContainerManifestHashes: ["e".repeat(64)],
        },
        code: "hash_mismatch",
      },
      {
        name: "expectedAuthorizingManifestHashes mismatch",
        input: {
          ...baseInput,
          expectedAuthorizingManifestHashes: ["e".repeat(64)],
        },
        code: "hash_mismatch",
      },
      {
        name: "expectedPredecessorCommitment mismatch",
        input: {
          ...baseInput,
          expectedPredecessorCommitment: fx.commitment3,
        },
        code: "hash_mismatch",
      },
      {
        name: "missing bridge on epoch >= 2",
        input: { ...baseInput, predecessorBridge: null },
        code: "missing_dependency",
      },
      {
        name: "missing keyring on epoch >= 2 when required",
        input: { ...baseInput, sealedKeyring: null },
        code: "missing_dependency",
      },
      {
        name: "non-canonical malformed signature",
        input: {
          ...baseInput,
          bundle: { ...fx.signed, signature: "not-a-valid-ml-dsa-signature" },
        },
        code: "signature_mismatch",
      },
      {
        name: "tampered signature",
        input: {
          ...baseInput,
          bundle: {
            ...fx.signed,
            signature: fx.signed.signature.startsWith("A")
              ? `B${fx.signed.signature.slice(1)}`
              : `A${fx.signed.signature.slice(1)}`,
          },
        },
        code: "signature_mismatch",
      },
      {
        name: "tampered signedAt without re-signing",
        input: {
          ...baseInput,
          bundle: { ...fx.signed, signedAt: "2026-12-04T12:05:01.000Z" },
        },
        code: "signature_mismatch",
      },
      {
        name: "tampered contentKeyCommitment with matching expectedCommitment",
        input: {
          ...baseInput,
          expectedContentKeyCommitment: fx.commitment1,
          bundle: { ...fx.signed, contentKeyCommitment: fx.commitment1 },
        },
        code: "signature_mismatch",
      },
      {
        name: "tampered openingContainerManifestHashes without re-signing",
        input: {
          ...baseInput,
          expectedOpeningContainerManifestHashes: ["9".repeat(64)],
          bundle: {
            ...fx.signed,
            openingContainerManifestHashes: ["9".repeat(64)],
          },
        },
        code: "signature_mismatch",
      },
    ];

    for (const testCase of cases) {
      const result = await verifyDocumentContentKeyBundle(testCase.input);
      expect(result.ok, testCase.name).toBe(false);
      if (!result.ok) {
        expect(result.error.code, testCase.name).toBe(testCase.code);
      }
    }
  });
});
