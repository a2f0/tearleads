import {
  type DocumentContentKeyTarget,
  deriveContainerKekWrappingPublicKey,
  deriveDocumentContentKeyCommitment,
  signDocumentContentKeyBundle,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  createdDocumentBody,
  createdDocumentLinkSet,
} from "../documents/createdLinkSet";
import { rememberRequestManifest } from "../requestManifests";
import { fixtureDocumentContentKey } from "../signedDocumentContentKeyBundleFixture";
import { type RegistrationSigner, signRegistrationEvent } from "./signing";
import { toWireRecord } from "./wire";

export async function createRootMetadataDocumentRequest(
  input: RegistrationSigner & {
    containerKey: Uint8Array;
    containerProjection: ContainerWriterProjectionResponse;
    organizationId: string;
    rootMetadataDocumentId: string;
  },
): Promise<DocumentCreateRequest> {
  const targetContainerKek = input.containerProjection.containerKeks.at(-1);
  if (!targetContainerKek) {
    throw new Error("Missing root container KEK for metadata document fixture");
  }

  const target: DocumentContentKeyTarget = {
    containerId: targetContainerKek.containerId,
    containerManifestHash: targetContainerKek.accessManifestHash,
    containerKeyEpochId: targetContainerKek.containerKeyEpochId,
    containerKeyEpoch: targetContainerKek.containerKeyEpoch,
  };
  const body = createdDocumentBody(target);
  const { event, eventHash } = await signRegistrationEvent({
    body,
    dependencyManifestHashes: input.containerProjection.path.map(
      (bundle) => bundle.manifestHash,
    ),
    objectKind: "document",
    objectId: input.rootMetadataDocumentId,
    organizationId: input.organizationId,
    signer: input,
  });
  const { manifest, manifestHash, targetHash } = await createdDocumentLinkSet(
    {
      documentId: input.rootMetadataDocumentId,
      eventHash,
      organizationId: input.organizationId,
    },
    target,
  );
  const contentKey = fixtureDocumentContentKey(input.rootMetadataDocumentId, 1);
  const contentKeyCommitment = await deriveDocumentContentKeyCommitment({
    contentKey,
    contentKeyEpoch: 1,
    documentId: input.rootMetadataDocumentId,
  });
  const containerKeyPublicKey = await deriveContainerKekWrappingPublicKey({
    containerId: target.containerId,
    keyMaterial: input.containerKey,
  });
  const wrappedContentKey = await wrapContentKeyToContainerPublicKey({
    binding: {
      kind: "Document",
      objectId: input.rootMetadataDocumentId,
      contentKeyEpoch: 1,
      containerId: target.containerId,
      containerKeyEpochId: target.containerKeyEpochId,
    },
    containerKeyPublicKey,
    contentKey,
  });
  const signedBundle = signDocumentContentKeyBundle(
    {
      version: 1,
      documentId: input.rootMetadataDocumentId,
      organizationId: input.organizationId,
      linkSetManifestHash: manifestHash,
      openingContainerManifestHashes: [target.containerManifestHash],
      authorizingManifestHashes: [...event.dependencyManifestHashes],
      contentKeyEpoch: 1,
      contentKeyCommitment,
      predecessorBridgeHash: null,
      sealedKeyringHash: null,
      signerUserId: input.userId,
      signerDeviceId: input.signerDeviceId,
      signerKeyFingerprint: input.signerKeyFingerprint,
      signedAt: "2026-12-04T12:00:00.000Z",
    },
    input.signingPrivateKey,
  );

  return rememberRequestManifest(
    {
      event: toWireRecord(event, "root metadata document request event"),
      body: toWireRecord(body, "root metadata document request body"),
      expectedManifestHash: manifestHash,
      targetContainerPathRefs: input.containerProjection.path.map((bundle) => ({
        containerId: (bundle.state as { containerId: string }).containerId,
        manifestHash: bundle.manifestHash,
      })),
      contentKeyBundle: {
        contentKeyCommitment,
        contentKeyEpoch: 1,
        linkSetManifestHash: manifestHash,
        predecessorBridge: null,
        sealedKeyring: null,
        signedBundle: {
          ...signedBundle,
          authorizingManifestHashes: [
            ...signedBundle.authorizingManifestHashes,
          ],
          openingContainerManifestHashes: [
            ...signedBundle.openingContainerManifestHashes,
          ],
        },
        targetHash,
        targets: [
          {
            ...target,
            ...wrappedContentKey,
          },
        ],
      },
    },
    manifest,
  );
}
