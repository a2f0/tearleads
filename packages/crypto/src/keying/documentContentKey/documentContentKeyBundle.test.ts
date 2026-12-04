import { describe, expect, test } from "bun:test";
import { wrapContentKeyToContainerPublicKey } from "../../envelopes/mlKemContentKeyEnvelope";
import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import { deriveContainerKekWrappingPublicKey } from "../containerKek/containerKekWrapping";
import type { DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE } from "../containerKek/contentKeyTargetTypes";
import {
  computeDocumentContentKeyBundleHash,
  computeDocumentContentKeyBundleTargetsHash,
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyBundle,
} from "./documentContentKeyBundle";
import { deriveDocumentContentKeyCommitment } from "./documentContentKeyCommitment";
import {
  computeDocumentContentKeyKeyringHash,
  sealDocumentContentKeyKeyring,
} from "./documentContentKeyKeyring";
import {
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
} from "./documentContentKeyPredecessor";
import type { DocumentContentKeyBundleTarget } from "./documentContentKeyTypes";

function makeKey(seed: number): Uint8Array {
  return Uint8Array.from(
    { length: 32 },
    (_unused, index) => (seed + index * 17) % 256,
  );
}

async function makeSignedTarget(input: {
  readonly containerId: string;
  readonly containerKeyEpoch: number;
  readonly containerKeyEpochId: string;
  readonly containerKek: Uint8Array;
  readonly containerManifestHash: string;
  readonly contentKey: Uint8Array;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
}): Promise<DocumentContentKeyBundleTarget> {
  const containerKeyPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: input.containerId,
    keyMaterial: input.containerKek,
  });
  const wrapped = await wrapContentKeyToContainerPublicKey({
    binding: {
      kind: "Document",
      objectId: input.documentId,
      contentKeyEpoch: input.contentKeyEpoch,
      containerId: input.containerId,
      containerKeyEpochId: input.containerKeyEpochId,
    },
    containerKeyPublicKey,
    contentKey: input.contentKey,
  });
  return {
    containerId: input.containerId,
    containerManifestHash: input.containerManifestHash,
    containerKeyEpochId: input.containerKeyEpochId,
    containerKeyEpoch: input.containerKeyEpoch,
    wrappedKey: wrapped.wrappedKey,
    wrappingMetadata: {
      suite: wrapped.wrappingMetadata
        .suite as typeof DOCUMENT_CONTENT_KEY_KEM_WRAP_SUITE,
      kemCipherText: wrapped.wrappingMetadata.kemCipherText,
    },
  };
}

describe("documentContentKeyBundle", () => {
  test("signs and verifies an epoch-1 device-signed bundle with ML-KEM wraps across two folders", async () => {
    const signer = generateSigningKeyPair(makeKey(101));
    const signerKeyFingerprint = await toFingerprint(signer.signingPublicKey);
    const documentId = "doc-bundle-1";
    const organizationId = "org-1";
    const linkSetManifestHash = "1".repeat(64);
    const targetHash = "2".repeat(64);
    const key1 = makeKey(1);
    const commitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });

    const targetB = await makeSignedTarget({
      containerId: "container-b",
      containerKeyEpoch: 1,
      containerKeyEpochId: "kek-b-1",
      containerKek: makeKey(31),
      containerManifestHash: "b".repeat(64),
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });
    const targetA = await makeSignedTarget({
      containerId: "container-a",
      containerKeyEpoch: 1,
      containerKeyEpochId: "kek-a-1",
      containerKek: makeKey(30),
      containerManifestHash: "a".repeat(64),
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });

    // Order-independent targets hash.
    const targetsHashAB = await computeDocumentContentKeyBundleTargetsHash([
      targetA,
      targetB,
    ]);
    const targetsHashBA = await computeDocumentContentKeyBundleTargetsHash([
      targetB,
      targetA,
    ]);
    expect(targetsHashAB).toBe(targetsHashBA);

    const signed = signDocumentContentKeyBundle(
      {
        version: 1,
        documentId,
        organizationId,
        linkSetManifestHash,
        targetHash,
        contentKeyEpoch: 1,
        contentKeyCommitment: commitment1,
        predecessorBridgeHash: null,
        sealedKeyringHash: null,
        targetsHash: targetsHashAB,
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
      expectedLinkSetManifestHash: linkSetManifestHash,
      expectedTargetHash: targetHash,
      targets: [targetB, targetA],
      predecessorBridge: null,
      sealedKeyring: null,
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.value.bundleHash).toBe(
        await computeDocumentContentKeyBundleHash(signed),
      );
    }
  });

  test("signs and verifies an epoch-2 bundle committing to predecessor bridge, sealed DEK keyring, and targets", async () => {
    const signer = generateSigningKeyPair(makeKey(101));
    const otherSigner = generateSigningKeyPair(makeKey(102));
    const signerKeyFingerprint = await toFingerprint(signer.signingPublicKey);
    const documentId = "doc-bundle-2";
    const organizationId = "org-1";
    const linkSetManifestHash = "3".repeat(64);
    const targetHash = "4".repeat(64);
    const key1 = makeKey(1);
    const key2 = makeKey(2);
    const commitment1 = await deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    });
    const commitment2 = await deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    });

    const bridge = await createDocumentContentKeyPredecessorBridge({
      documentId,
      predecessorContentKey: key1,
      predecessorEpoch: 1,
      predecessorCommitment: commitment1,
      successorContentKey: key2,
      successorEpoch: 2,
      successorCommitment: commitment2,
    });
    const keyring = await sealDocumentContentKeyKeyring({
      documentId,
      entries: [
        {
          contentKeyEpoch: 1,
          contentKeyCommitment: commitment1,
          keyMaterial: key1,
        },
      ],
      contentKeyEpoch: 2,
      successorContentKey: key2,
      successorContentKeyCommitment: commitment2,
    });
    const targetA = await makeSignedTarget({
      containerId: "container-a",
      containerKeyEpoch: 2,
      containerKeyEpochId: "kek-a-2",
      containerKek: makeKey(40),
      containerManifestHash: "c".repeat(64),
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    });
    const targetsHash = await computeDocumentContentKeyBundleTargetsHash([
      targetA,
    ]);

    const signed = signDocumentContentKeyBundle(
      {
        version: 1,
        documentId,
        organizationId,
        linkSetManifestHash,
        targetHash,
        contentKeyEpoch: 2,
        contentKeyCommitment: commitment2,
        predecessorBridgeHash:
          await computeDocumentContentKeyPredecessorBridgeHash(bridge),
        sealedKeyringHash: await computeDocumentContentKeyKeyringHash(keyring),
        targetsHash,
        signerUserId: "user-alice",
        signerDeviceId: "device-alice-1",
        signerKeyFingerprint,
        signedAt: "2026-12-04T12:05:00.000Z",
      },
      signer.signingPrivateKey,
    );

    const verified = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      expectedDocumentId: documentId,
      expectedOrganizationId: organizationId,
      expectedLinkSetManifestHash: linkSetManifestHash,
      expectedTargetHash: targetHash,
      targets: [targetA],
      predecessorBridge: bridge,
      sealedKeyring: keyring,
    });
    expect(verified.ok).toBe(true);

    // Rejects wrong signer public key.
    const wrongSigner = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: otherSigner.signingPublicKey,
      targets: [targetA],
      predecessorBridge: bridge,
      sealedKeyring: keyring,
    });
    expect(wrongSigner.ok).toBe(false);
    if (!wrongSigner.ok) {
      expect(wrongSigner.error.code).toBe("signer_mismatch");
    }

    // Rejects substituted target wrap.
    const swappedTarget = await makeSignedTarget({
      containerId: "container-a",
      containerKeyEpoch: 2,
      containerKeyEpochId: "kek-a-2",
      containerKek: makeKey(40),
      containerManifestHash: "c".repeat(64),
      contentKey: makeKey(99),
      contentKeyEpoch: 2,
      documentId,
    });
    const badTargets = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      targets: [swappedTarget],
      predecessorBridge: bridge,
      sealedKeyring: keyring,
    });
    expect(badTargets.ok).toBe(false);
    if (!badTargets.ok) {
      expect(badTargets.error.code).toBe("hash_mismatch");
    }

    // Rejects missing bridge or keyring on epoch >= 2.
    const missingBridge = await verifyDocumentContentKeyBundle({
      bundle: signed,
      signerPublicKey: signer.signingPublicKey,
      predecessorBridge: null,
      sealedKeyring: keyring,
    });
    expect(missingBridge.ok).toBe(false);
    if (!missingBridge.ok) {
      expect(missingBridge.error.code).toBe("missing_dependency");
    }

    // Rejects tampered signature.
    const tamperedSignature = await verifyDocumentContentKeyBundle({
      bundle: {
        ...signed,
        signature: signed.signature.startsWith("A")
          ? `B${signed.signature.slice(1)}`
          : `A${signed.signature.slice(1)}`,
      },
      signerPublicKey: signer.signingPublicKey,
    });
    expect(tamperedSignature.ok).toBe(false);
    if (!tamperedSignature.ok) {
      expect(tamperedSignature.error.code).toBe("signature_mismatch");
    }
  });

  test("rejects epoch-1 bundle with bridge/keyring and epoch-2 bundle without them", async () => {
    const signer = generateSigningKeyPair(makeKey(101));
    const signerKeyFingerprint = await toFingerprint(signer.signingPublicKey);
    const base = {
      version: 1 as const,
      documentId: "doc-rules",
      organizationId: "org-1",
      linkSetManifestHash: "1".repeat(64),
      targetHash: "2".repeat(64),
      contentKeyCommitment: "3".repeat(64),
      targetsHash: "4".repeat(64),
      signerUserId: "user-alice",
      signerDeviceId: "device-1",
      signerKeyFingerprint,
      signedAt: "2026-12-04T12:10:00.000Z",
    };

    expect(() =>
      signDocumentContentKeyBundle(
        {
          ...base,
          contentKeyEpoch: 1,
          predecessorBridgeHash: "5".repeat(64),
          sealedKeyringHash: "6".repeat(64),
        },
        signer.signingPrivateKey,
      ),
    ).toThrow();

    expect(() =>
      signDocumentContentKeyBundle(
        {
          ...base,
          contentKeyEpoch: 2,
          predecessorBridgeHash: null,
          sealedKeyringHash: null,
        },
        signer.signingPrivateKey,
      ),
    ).toThrow();
  });
});
