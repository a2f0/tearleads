import { expect } from "bun:test";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";
import { authenticate } from "./authenticate";
import { contentKeyEnvelopeFixture } from "./contentKeyEnvelope";
import type { CreatedDocumentFixture } from "./documentAcknowledgementFixture";
import {
  accessManifestFromContainerResponse,
  buildRootGrantRequest,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "./keyingWriterProjectionKit";
import { buildRootRevokeRequest } from "./keyingWriterProjectionRevoke";
import { registerUser } from "./registerUser";
import {
  decodeServedDocumentProjectionItem,
  queryDocumentWriterProjectionRequest,
} from "./servedWriterProjection";
import { buildSignedDocumentContentKeyBundleArtifacts } from "./signedDocumentContentKeyBundleFixture";
import { withStoredContainerMutation } from "./storedContainerMutation";

/**
 * Shares the root with a throwaway recipient and immediately revokes them,
 * rotating the root container key epoch under every pre-existing document's
 * stored content-key bundle — the state the stale-bundle protocol handles.
 */
export async function shareAndRevokeRoot(input: {
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}) {
  const recipient = createTestUser();
  await registerUser(recipient);
  await authenticate(recipient);

  const shareRequest = await buildRootGrantRequest({
    previous: input.root.bundle,
    previousKekState: input.root.kekState,
    recipient,
    signer: input.owner,
  });
  const shareResponse = await routeApp.request(
    `/containers/${input.root.kekState.containerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(shareRequest),
    },
  );
  expect(shareResponse.status).toBe(200);
  const sharedBody = await shareResponse.json();
  expect(isContainerMutationResponse(sharedBody)).toBe(true);
  const shared = await withStoredContainerMutation(sharedBody);

  const revokeRequest = await buildRootRevokeRequest({
    previous: await accessManifestFromContainerResponse(shared),
    previousKekState: await kekStateFromContainerResponse(shared),
    revokedUser: recipient,
    signer: input.owner,
  });
  const revokeResponse = await routeApp.request(
    `/containers/${input.root.kekState.containerId}/revoke`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(revokeRequest),
    },
  );
  expect(revokeResponse.status).toBe(200);
  const revokedBody = await revokeResponse.json();
  expect(isContainerMutationResponse(revokedBody)).toBe(true);
  const revoked = await withStoredContainerMutation(revokedBody);
  // The revoke rotated the container key epoch; the document's stored bundle
  // still points at the pre-revoke epoch.
  expect(revoked.containerKek.containerKeyEpochId).not.toBe(
    input.root.kekState.containerKeyEpochId,
  );

  return {
    revokedKek: await kekStateFromContainerResponse(revoked),
    revokedManifest: await accessManifestFromContainerResponse(revoked),
  };
}

export async function getWriterProjection(
  owner: TestUser,
  documentId: string,
): Promise<{ response: Response; projection: unknown }> {
  const response = await queryDocumentWriterProjectionRequest(
    documentId,
    owner.token,
  );
  const body: unknown = await response.json();
  if (response.status !== 200) {
    return { response, projection: body };
  }
  const item = decodeServedDocumentProjectionItem(body);
  return {
    response,
    projection: "failure" in item ? item.failure : item.projection,
  };
}

export async function postDocumentSync(
  owner: TestUser,
  documentId: string,
  request: unknown,
): Promise<Response> {
  return routeApp.request(`/documents/${documentId}/sync`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
  });
}

/**
 * The bundle a healing writer submits: the (opaque, re-wrapped) content key
 * bound to the post-revoke targets at the next content-key epoch.
 */
export async function buildHealedContentKeyBundle(input: {
  readonly created: CreatedDocumentFixture;
  readonly owner: TestUser;
  readonly revokedKek: Awaited<
    ReturnType<typeof kekStateFromContainerResponse>
  >;
  readonly revokedManifestHash: string;
}): Promise<CreatedDocumentFixture["contentKeyBundle"]> {
  const targets = [
    {
      containerId: input.revokedKek.containerId,
      containerManifestHash: input.revokedManifestHash,
      containerKeyEpochId: input.revokedKek.containerKeyEpochId,
      containerKeyEpoch: input.revokedKek.containerKeyEpoch,
    },
  ];
  const contentKeyEpoch = input.created.contentKeyEpoch + 1;
  const organizationId = String(
    Reflect.get(input.created.accessManifest.state, "organizationId"),
  );
  const bundleArtifacts = await buildSignedDocumentContentKeyBundleArtifacts({
    contentKeyEpoch,
    documentId: input.created.id,
    linkSetManifestHash: input.created.manifestHash,
    openingContainerManifestHashes: [input.revokedManifestHash],
    organizationId,
    signer: input.owner,
  });

  return {
    ...bundleArtifacts,
    contentKeyEpoch,
    documentId: input.created.id,
    linkSetManifestHash: input.created.manifestHash,
    targetHash: await computeDocumentContentKeyTargetHash(targets),
    targets: targets.map((target) => ({
      ...target,
      ...contentKeyEnvelopeFixture(
        "Document",
        `document-key:${input.created.id}:rewrapped`,
      ),
    })),
  };
}
