import { toFingerprint } from "../../primitives/fingerprint";
import { generateSigningKeyPair } from "../../signing/generateKeyPair";
import { signDocumentContentKeyBundle } from "./documentContentKeyBundle";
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

export function makeBundleTestKey(seed: number): Uint8Array {
  return Uint8Array.from(
    { length: 32 },
    (_unused, index) => (seed + index * 17) % 256,
  );
}

async function makeEpochKeys(documentId: string) {
  const key1 = makeBundleTestKey(1);
  const key2 = makeBundleTestKey(2);
  const key3 = makeBundleTestKey(3);
  const [commitment1, commitment2, commitment3] = await Promise.all([
    deriveDocumentContentKeyCommitment({
      contentKey: key1,
      contentKeyEpoch: 1,
      documentId,
    }),
    deriveDocumentContentKeyCommitment({
      contentKey: key2,
      contentKeyEpoch: 2,
      documentId,
    }),
    deriveDocumentContentKeyCommitment({
      contentKey: key3,
      contentKeyEpoch: 3,
      documentId,
    }),
  ]);
  return { key1, key2, key3, commitment1, commitment2, commitment3 };
}

export async function makeEpoch2BundleFixture(documentId = "doc-bundle-2") {
  const signer = generateSigningKeyPair(makeBundleTestKey(101));
  const otherSigner = generateSigningKeyPair(makeBundleTestKey(102));
  const signerKeyFingerprint = await toFingerprint(signer.signingPublicKey);
  const organizationId = "org-1";
  const linkSetManifestHash = "3".repeat(64);
  const openingContainerManifestHashes = ["c".repeat(64)];
  const authorizingManifestHashes = ["c".repeat(64), "d".repeat(64)];
  const keys = await makeEpochKeys(documentId);

  const bridge = await createDocumentContentKeyPredecessorBridge({
    documentId,
    predecessorContentKey: keys.key1,
    predecessorEpoch: 1,
    predecessorCommitment: keys.commitment1,
    successorContentKey: keys.key2,
    successorEpoch: 2,
    successorCommitment: keys.commitment2,
  });
  const verifiedEntry1 = await verifyDocumentContentKeyKeyringEntry({
    documentId,
    entry: {
      contentKeyEpoch: 1,
      contentKeyCommitment: keys.commitment1,
      keyMaterial: keys.key1,
    },
    expectedCommitment: keys.commitment1,
  });
  const keyring = await sealDocumentContentKeyKeyring({
    documentId,
    entries: [verifiedEntry1],
    contentKeyEpoch: 2,
    successorContentKey: keys.key2,
    successorContentKeyCommitment: keys.commitment2,
  });

  const signed = signDocumentContentKeyBundle(
    {
      version: 1,
      documentId,
      organizationId,
      linkSetManifestHash,
      openingContainerManifestHashes,
      authorizingManifestHashes,
      contentKeyEpoch: 2,
      contentKeyCommitment: keys.commitment2,
      predecessorBridgeHash:
        await computeDocumentContentKeyPredecessorBridgeHash(bridge),
      sealedKeyringHash: await computeDocumentContentKeyKeyringHash(keyring),
      signerUserId: "user-alice",
      signerDeviceId: "device-alice-1",
      signerKeyFingerprint,
      signedAt: "2026-12-04T12:05:00.000Z",
    },
    signer.signingPrivateKey,
  );

  return {
    signer,
    otherSigner,
    documentId,
    organizationId,
    linkSetManifestHash,
    openingContainerManifestHashes,
    authorizingManifestHashes,
    ...keys,
    bridge,
    keyring,
    signed,
  };
}
