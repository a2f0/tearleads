import { createHash } from "node:crypto";
import {
  compareCanonicalStrings,
  computeDocumentContentKeyKeyringHash,
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyPredecessorBridge,
  deriveDocumentContentKeyCommitment,
  type SignedDocumentContentKeyBundle,
  sealDocumentContentKeyKeyring,
  signDocumentContentKeyBundle,
  verifyDocumentContentKeyKeyringEntry,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { SignedDocumentContentKeyBundleWireRecord } from "@tearleads/validators/util";

function toWireSignedBundle(
  bundle: SignedDocumentContentKeyBundle,
): SignedDocumentContentKeyBundleWireRecord {
  return {
    ...bundle,
    authorizingManifestHashes: [...bundle.authorizingManifestHashes],
    openingContainerManifestHashes: [...bundle.openingContainerManifestHashes],
  };
}

const TEXT_ENCODER = new TextEncoder();

export function fixtureDocumentContentKey(
  documentId: string,
  contentKeyEpoch: number,
  seedSuffix = "",
): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(
        TEXT_ENCODER.encode(
          `tearleads.test.document-content-key:${documentId}:${contentKeyEpoch}${seedSuffix}`,
        ),
      )
      .digest(),
  );
}

export async function fixtureDocumentContentKeyCommitment(
  documentId: string,
  contentKeyEpoch: number,
  seedSuffix = "",
): Promise<string> {
  return deriveDocumentContentKeyCommitment({
    contentKey: fixtureDocumentContentKey(
      documentId,
      contentKeyEpoch,
      seedSuffix,
    ),
    contentKeyEpoch,
    documentId,
  });
}

export async function buildSignedDocumentContentKeyBundleArtifacts(input: {
  readonly authorizingManifestHashes?: readonly string[] | undefined;
  readonly contentKeyCommitment?: string | undefined;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHashes: readonly string[];
  readonly organizationId: string;
  readonly seedSuffix?: string | undefined;
  readonly signedAt?: string | undefined;
  readonly signer: Pick<TestUser, "fingerprint" | "signing" | "userId">;
  readonly signerDeviceId?: string | undefined;
}): Promise<{
  readonly contentKeyCommitment: string;
  readonly predecessorBridge: DocumentContentKeyPredecessorBridge | null;
  readonly sealedKeyring: DocumentContentKeyKeyring | null;
  readonly signedBundle: SignedDocumentContentKeyBundleWireRecord;
}> {
  const openingContainerManifestHashes = [
    ...new Set(input.openingContainerManifestHashes),
  ].sort(compareCanonicalStrings);
  const authorizingManifestHashes = [
    ...new Set(
      input.authorizingManifestHashes ?? openingContainerManifestHashes,
    ),
  ].sort(compareCanonicalStrings);
  const signedAt = input.signedAt ?? "2026-12-04T12:00:00.000Z";
  const signerDeviceId = input.signerDeviceId ?? "test-device";

  if (input.contentKeyEpoch === 1) {
    const contentKeyCommitment =
      input.contentKeyCommitment ??
      (await fixtureDocumentContentKeyCommitment(
        input.documentId,
        1,
        input.seedSuffix,
      ));
    const signedBundle = signDocumentContentKeyBundle(
      {
        version: 1,
        documentId: input.documentId,
        organizationId: input.organizationId,
        linkSetManifestHash: input.linkSetManifestHash,
        openingContainerManifestHashes,
        authorizingManifestHashes,
        contentKeyEpoch: 1,
        contentKeyCommitment,
        predecessorBridgeHash: null,
        sealedKeyringHash: null,
        signerUserId: input.signer.userId,
        signerDeviceId,
        signerKeyFingerprint: input.signer.fingerprint,
        signedAt,
      },
      input.signer.signing.signingPrivateKey,
    );
    return {
      contentKeyCommitment,
      predecessorBridge: null,
      sealedKeyring: null,
      signedBundle: toWireSignedBundle(signedBundle),
    };
  }

  const verifiedEntries = [];
  let predecessorKey: Uint8Array | null = null;
  let predecessorCommitment = "";
  for (let epoch = 1; epoch < input.contentKeyEpoch; epoch += 1) {
    const keyMaterial = fixtureDocumentContentKey(input.documentId, epoch);
    const commitment = await deriveDocumentContentKeyCommitment({
      contentKey: keyMaterial,
      contentKeyEpoch: epoch,
      documentId: input.documentId,
    });
    verifiedEntries.push(
      await verifyDocumentContentKeyKeyringEntry({
        documentId: input.documentId,
        entry: {
          contentKeyEpoch: epoch,
          contentKeyCommitment: commitment,
          keyMaterial,
        },
        expectedCommitment: commitment,
      }),
    );
    if (epoch === input.contentKeyEpoch - 1) {
      predecessorKey = keyMaterial;
      predecessorCommitment = commitment;
    }
  }
  if (!predecessorKey) {
    throw new Error("Expected predecessor key for epoch >= 2");
  }
  const successorKey = fixtureDocumentContentKey(
    input.documentId,
    input.contentKeyEpoch,
    input.seedSuffix,
  );
  const contentKeyCommitment =
    input.contentKeyCommitment ??
    (await deriveDocumentContentKeyCommitment({
      contentKey: successorKey,
      contentKeyEpoch: input.contentKeyEpoch,
      documentId: input.documentId,
    }));
  const predecessorBridge = await createDocumentContentKeyPredecessorBridge({
    documentId: input.documentId,
    predecessorContentKey: predecessorKey,
    predecessorEpoch: input.contentKeyEpoch - 1,
    predecessorCommitment,
    successorContentKey: successorKey,
    successorEpoch: input.contentKeyEpoch,
    successorCommitment: contentKeyCommitment,
  });
  const sealedKeyring = await sealDocumentContentKeyKeyring({
    documentId: input.documentId,
    entries: verifiedEntries,
    contentKeyEpoch: input.contentKeyEpoch,
    successorContentKey: successorKey,
    successorContentKeyCommitment: contentKeyCommitment,
  });
  const signedBundle = signDocumentContentKeyBundle(
    {
      version: 1,
      documentId: input.documentId,
      organizationId: input.organizationId,
      linkSetManifestHash: input.linkSetManifestHash,
      openingContainerManifestHashes,
      authorizingManifestHashes,
      contentKeyEpoch: input.contentKeyEpoch,
      contentKeyCommitment,
      predecessorBridgeHash:
        await computeDocumentContentKeyPredecessorBridgeHash(predecessorBridge),
      sealedKeyringHash:
        await computeDocumentContentKeyKeyringHash(sealedKeyring),
      signerUserId: input.signer.userId,
      signerDeviceId,
      signerKeyFingerprint: input.signer.fingerprint,
      signedAt,
    },
    input.signer.signing.signingPrivateKey,
  );
  return {
    contentKeyCommitment,
    predecessorBridge,
    sealedKeyring,
    signedBundle: toWireSignedBundle(signedBundle),
  };
}
