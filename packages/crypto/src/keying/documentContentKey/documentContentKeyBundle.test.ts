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
import {
  createBundleVerifyInput,
  createEpoch2BundleVerifyInput,
  expectBundleRejectsWithCode,
  makeDocumentKeyCommitment,
  type VerifyBundleInput,
} from "./documentContentKeyScenario.testFixtures";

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
    const commitment1 = await makeDocumentKeyCommitment(documentId, 1, key1);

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

    const baseEpoch1Verify = createBundleVerifyInput({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      documentId,
      organizationId,
      contentKeyEpoch: 1,
      contentKeyCommitment: commitment1,
      linkSetManifestHash,
      openingContainerManifestHashes,
      predecessorBridge: null,
      sealedKeyring: null,
    });

    const verified = await verifyDocumentContentKeyBundle({
      ...baseEpoch1Verify,
      expectedOpeningContainerManifestHashes: ["b".repeat(64), "a".repeat(64)],
      expectedAuthorizingManifestHashes: authorizingManifestHashes,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.bundleHash).toBe(
        await computeDocumentContentKeyBundleHash(signed),
      );
    }

    // Rejects non-null bridge or keyring accompanying an epoch-1 bundle.
    const epoch2 = await makeEpoch2BundleFixture(documentId);
    await expectBundleRejectsWithCode(
      { ...baseEpoch1Verify, predecessorBridge: epoch2.bridge },
      "invalid_shape",
    );
    await expectBundleRejectsWithCode(
      { ...baseEpoch1Verify, sealedKeyring: epoch2.keyring },
      "invalid_shape",
    );
  });

  test("verifies epoch-2 bundle, optional dek-log keyring omission, and expected binding rejections", async () => {
    const fx = await makeEpoch2BundleFixture();
    const baseInput = createEpoch2BundleVerifyInput(fx, {
      includeAuthorizing: true,
      includePredecessorCommitment: true,
    });

    expect((await verifyDocumentContentKeyBundle(baseInput)).ok).toBe(true);

    // dek-log entries omit sealedKeyring when keyringForEpoch targets another epoch.
    const withoutKeyringAllowed = await verifyDocumentContentKeyBundle({
      ...baseInput,
      requireSealedKeyring: false,
      sealedKeyring: null,
    });
    expect(withoutKeyringAllowed.ok).toBe(true);

    const tamperedBundleCase = (
      name: string,
      bundlePatch: Partial<typeof fx.signed>,
      inputPatch: Partial<VerifyBundleInput> = {},
    ): {
      name: string;
      input: VerifyBundleInput;
      code: KeyingVerificationCode;
    } => ({
      name,
      input: {
        ...baseInput,
        ...inputPatch,
        bundle: { ...fx.signed, ...bundlePatch },
      },
      code: "signature_mismatch",
    });

    const cases: Array<{
      name: string;
      input: VerifyBundleInput;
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
      tamperedBundleCase("non-canonical malformed signature", {
        signature: "not-a-valid-ml-dsa-signature",
      }),
      tamperedBundleCase("tampered signature", {
        signature: fx.signed.signature.startsWith("A")
          ? `B${fx.signed.signature.slice(1)}`
          : `A${fx.signed.signature.slice(1)}`,
      }),
      tamperedBundleCase("tampered signedAt without re-signing", {
        signedAt: "2026-12-04T12:05:01.000Z",
      }),
      tamperedBundleCase(
        "tampered contentKeyCommitment with matching expectedCommitment",
        { contentKeyCommitment: fx.commitment1 },
        { expectedContentKeyCommitment: fx.commitment1 },
      ),
      tamperedBundleCase(
        "tampered openingContainerManifestHashes without re-signing",
        { openingContainerManifestHashes: ["9".repeat(64)] },
        { expectedOpeningContainerManifestHashes: ["9".repeat(64)] },
      ),
    ];

    for (const testCase of cases) {
      await expectBundleRejectsWithCode(
        testCase.input,
        testCase.code,
        testCase.name,
      );
    }
  });
});
