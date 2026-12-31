import { expect } from "bun:test";
import {
  computeAccessManifestHash,
  computeDocumentContentKeyTargetHash,
  type DocumentLinkAccessEventBody,
  deriveDocumentLinkSetManifest,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  DocumentCreateRequest,
} from "@tearleads/validators/request";
import {
  type DocumentCreateResponse,
  isDocumentCreateResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import { contentKeyEnvelopeFixture } from "./contentKeyEnvelope";
import {
  type CreatedDocumentFixture,
  withDocumentMutationArtifacts,
} from "./documents/documentAcknowledgementFixture";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
  type StoredRootFixture,
} from "./keyingWriterProjectionCore";
import { rememberRequestManifest } from "./requestManifests";
import { buildSignedDocumentContentKeyBundleArtifacts } from "./signedDocumentContentKeyBundleFixture";

export async function createDocumentRequest(input: {
  readonly containerPath?: readonly AccessManifestBundleWire[] | undefined;
  readonly documentId?: string | undefined;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<DocumentCreateRequest> {
  const documentId = input.documentId ?? crypto.randomUUID();
  const containerPath = input.containerPath ?? [input.root.bundle];
  const organizationId = asVerifiedContainerManifest(input.root.bundle).state
    .organizationId;
  const body: DocumentLinkAccessEventBody = {
    blobRewraps: [],
    eventType: "document.link",
    containerId: input.root.kekState.containerId,
    containerManifestHash: input.root.bundle.manifestHash,
  };
  const event = await createSignedAccessEvent({
    body,
    dependencyManifestHashes: containerPath.map((b) => b.manifestHash),
    objectId: documentId,
    objectKind: "document",
    organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  const manifest = await deriveDocumentLinkSetManifest({
    version: 1,
    documentId,
    organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash: event.eventHash,
    linkedContainerIds: [input.root.kekState.containerId],
  });
  const manifestHash = await computeAccessManifestHash(manifest);
  const targets = [
    {
      containerId: input.root.kekState.containerId,
      containerManifestHash: input.root.bundle.manifestHash,
      containerKeyEpochId: input.root.kekState.containerKeyEpochId,
      containerKeyEpoch: input.root.kekState.containerKeyEpoch,
    },
  ];
  const targetHash = await computeDocumentContentKeyTargetHash(targets);
  const bundleArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: containerPath.map(
      (bundle) => bundle.manifestHash,
    ),
    contentKeyEpoch: 1,
    documentId,
    linkSetManifestHash: manifestHash,
    openingContainerManifestHashes: targets.map((t) => t.containerManifestHash),
    organizationId,
    signer: input.owner,
  });

  return rememberRequestManifest(
    {
      event: event.event as unknown as Record<string, unknown>,
      body: body as unknown as Record<string, unknown>,
      expectedManifestHash: manifestHash,
      targetContainerPathRefs: containerPath.map((bundle) => ({
        containerId: asVerifiedContainerManifest(bundle).state.containerId,
        manifestHash: bundle.manifestHash,
      })),
      contentKeyBundle: {
        ...bundleArtifacts,
        contentKeyEpoch: 1,
        linkSetManifestHash: manifestHash,
        targetHash,
        targets: targets.map((target) => ({
          ...target,
          ...contentKeyEnvelopeFixture(
            "Document",
            `document-key:${documentId}`,
          ),
        })),
      },
    },
    manifest,
  );
}

export async function createDocument(input: {
  readonly containerPath?: readonly AccessManifestBundleWire[] | undefined;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}): Promise<CreatedDocumentFixture> {
  const request = await createDocumentRequest(input);
  const headers = {
    Authorization: `Bearer ${input.owner.token}`,
    "Content-Type": "application/json",
  };
  const createResponse = await routeApp.request("/documents", {
    method: "POST",
    headers,
    body: JSON.stringify(request),
  });
  expect(createResponse.status).toBe(200);
  const created = await createResponse.json();
  expect(isDocumentCreateResponse(created)).toBe(true);
  return withDocumentMutationArtifacts(
    request,
    created as DocumentCreateResponse,
  );
}
