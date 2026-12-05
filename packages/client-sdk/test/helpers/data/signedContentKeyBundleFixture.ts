import {
  compareCanonicalStrings,
  signDocumentContentKeyBundle,
  toFingerprint,
} from "@tearleads/crypto";
import type { SignedDocumentContentKeyBundleWireRecord } from "@tearleads/validators/util";
import type { DocumentCreateAuthor } from "../../../src/data/documents/shared/types";

export function placeholderSignedDocumentContentKeyBundle(input: {
  readonly authorizingManifestHashes?: readonly string[] | undefined;
  readonly contentKeyCommitment: string;
  readonly contentKeyEpoch: number;
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHashes: readonly string[];
  readonly organizationId?: string | undefined;
  readonly predecessorBridgeHash?: string | null | undefined;
  readonly sealedKeyringHash?: string | null | undefined;
  readonly signerDeviceId?: string | undefined;
  readonly signerKeyFingerprint?: string | undefined;
  readonly signerUserId?: string | undefined;
}): SignedDocumentContentKeyBundleWireRecord {
  const opening = [...new Set(input.openingContainerManifestHashes)].sort(
    compareCanonicalStrings,
  );
  const authorizing = [
    ...new Set(input.authorizingManifestHashes ?? opening),
  ].sort(compareCanonicalStrings);
  return {
    authorizingManifestHashes: authorizing,
    contentKeyCommitment: input.contentKeyCommitment,
    contentKeyEpoch: input.contentKeyEpoch,
    documentId: input.documentId,
    linkSetManifestHash: input.linkSetManifestHash,
    openingContainerManifestHashes: opening,
    organizationId: input.organizationId ?? "organization-1",
    predecessorBridgeHash: input.predecessorBridgeHash ?? null,
    sealedKeyringHash: input.sealedKeyringHash ?? null,
    signature: "A".repeat(16),
    signedAt: "2026-12-04T00:00:00.000Z",
    signerDeviceId: input.signerDeviceId ?? "device-1",
    signerKeyFingerprint: input.signerKeyFingerprint ?? "d".repeat(64),
    signerUserId: input.signerUserId ?? "user-1",
    version: 1,
  };
}

export function signEpoch1ContentKeyBundleForFixture(input: {
  readonly author: DocumentCreateAuthor;
  readonly authorizingManifestHashes: readonly string[];
  readonly contentKeyCommitment: string;
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHashes: readonly string[];
  readonly organizationId: string;
  readonly signedAt?: string | undefined;
}): SignedDocumentContentKeyBundleWireRecord {
  const signed = signDocumentContentKeyBundle(
    {
      authorizingManifestHashes: [
        ...new Set(input.authorizingManifestHashes),
      ].sort(compareCanonicalStrings),
      contentKeyCommitment: input.contentKeyCommitment,
      contentKeyEpoch: 1,
      documentId: input.documentId,
      linkSetManifestHash: input.linkSetManifestHash,
      openingContainerManifestHashes: [
        ...new Set(input.openingContainerManifestHashes),
      ].sort(compareCanonicalStrings),
      organizationId: input.organizationId,
      predecessorBridgeHash: null,
      sealedKeyringHash: null,
      signedAt: input.signedAt ?? "2026-12-04T00:00:00.000Z",
      signerDeviceId: input.author.signerDeviceId,
      signerKeyFingerprint: input.author.signerKeyFingerprint,
      signerUserId: input.author.signerUserId,
      version: 1,
    },
    input.author.signerPrivateKey,
  );
  return {
    ...signed,
    authorizingManifestHashes: [...signed.authorizingManifestHashes],
    openingContainerManifestHashes: [...signed.openingContainerManifestHashes],
  };
}

export async function signEpoch1BundleWithSigner(input: {
  readonly authorizingManifestHashes: readonly string[];
  readonly contentKeyCommitment: string;
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly openingContainerManifestHashes: readonly string[];
  readonly organizationId: string;
  readonly signedAt?: string | undefined;
  readonly signer: {
    readonly keyPair: {
      readonly signingPrivateKey: Uint8Array;
      readonly signingPublicKey: Uint8Array;
    };
    readonly userId: string;
  };
}): Promise<SignedDocumentContentKeyBundleWireRecord> {
  const signed = signDocumentContentKeyBundle(
    {
      authorizingManifestHashes: [
        ...new Set(input.authorizingManifestHashes),
      ].sort(compareCanonicalStrings),
      contentKeyCommitment: input.contentKeyCommitment,
      contentKeyEpoch: 1,
      documentId: input.documentId,
      linkSetManifestHash: input.linkSetManifestHash,
      openingContainerManifestHashes: [
        ...new Set(input.openingContainerManifestHashes),
      ].sort(compareCanonicalStrings),
      organizationId: input.organizationId,
      predecessorBridgeHash: null,
      sealedKeyringHash: null,
      signedAt: input.signedAt ?? "2026-12-04T00:00:00.000Z",
      signerDeviceId: "test-device",
      signerKeyFingerprint: await toFingerprint(
        input.signer.keyPair.signingPublicKey,
      ),
      signerUserId: input.signer.userId,
      version: 1,
    },
    input.signer.keyPair.signingPrivateKey,
  );
  return {
    ...signed,
    authorizingManifestHashes: [...signed.authorizingManifestHashes],
    openingContainerManifestHashes: [...signed.openingContainerManifestHashes],
  };
}
