import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  type DocumentContentKeyTarget,
  type DocumentLinkAccessEventBody,
  type DocumentLinkSetManifestState,
  deriveContainerKekWrappingPublicKey,
  deriveDocumentContentKeyCommitment,
  deriveDocumentLinkSetManifest,
  signDocumentContentKeyBundle,
  wrapContentKeyToContainerPublicKey,
} from "@tearleads/crypto";
import type { DocumentCreateRequest } from "@tearleads/validators/request";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import { rememberRequestManifest } from "../requestManifests";
import { fixtureDocumentContentKey } from "../signedDocumentContentKeyBundleFixture";
import { signRegistrationEvent } from "./signing";
import { toWireRecord } from "./wire";

export async function createRootMetadataDocumentRequest(input: {
  containerKey: Uint8Array;
  containerProjection: ContainerWriterProjectionResponse;
  organizationId: string;
  rootMetadataDocumentId: string;
  signerDeviceId: string;
  signerKeyFingerprint: string;
  signingPrivateKey: Uint8Array;
  userId: string;
}): Promise<DocumentCreateRequest> {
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
  const body: DocumentLinkAccessEventBody = {
    blobRewraps: [],
    eventType: "document.link",
    containerId: target.containerId,
    containerManifestHash: target.containerManifestHash,
  };
  const { event, eventHash } = await signRegistrationEvent({
    body,
    dependencyManifestHashes: input.containerProjection.path.map(
      (bundle) => bundle.manifestHash,
    ),
    eventType: "document.link",
    objectKind: "document",
    objectId: input.rootMetadataDocumentId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    signerDeviceId: input.signerDeviceId,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signerPrivateKey: input.signingPrivateKey,
    signerUserId: input.userId,
  });
  const state: DocumentLinkSetManifestState = {
    version: 1,
    documentId: input.rootMetadataDocumentId,
    organizationId: input.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    linkedContainerIds: [target.containerId],
  };
  const manifest = await deriveDocumentLinkSetManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const targetHash = await computeDocumentContentKeyTargetHash([target]);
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
